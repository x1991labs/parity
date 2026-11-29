/**
 * End to end, locally: the REAL `parity-executor` binary, built from the crate
 * as it is, polls this application's control-plane routes over HTTP, runs a
 * job against two local stub servers, and the result lands in the database
 * with the ledger settled. It also carries out VERIFICATION PROBES: a
 * destination is verified by the well-known HTTP token because the real
 * binary fetched it, behind its egress guard, from a local TLS stub.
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
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { localDnsZone } from '../src/server/adapters/dns/index.ts';
import { query } from '../src/server/db.ts';
import { CREDENTIALS_NOT_CHECKED } from '../src/server/managed/executor.ts';
import { planPreflight } from '../src/server/managed/runs.ts';
import { PROBE_VERSION, b64, cancelPayload, credentialsPlaintext, jobPayload, probePayload, randomHex, seal, sha256Hex, signEnvelope, utf8 } from '../src/server/managed/wire.ts';
import { heldOpen, spentInPeriod, periodOf } from '../src/server/usage-ledger.ts';
import { actor, call, createProject, resetDb, setPlan, shutdown, type Actor } from './helpers.ts';
import { EXECUTOR_ID, challenge, check, destinationOf, enableManaged, newKeys, probeRows, runRow, verified, type TestKeys } from './managed-helpers.ts';

/**
 * THE ONE THING REPLACED IN THIS APPLICATION FOR THESE TESTS. The executor's
 * test build is told that 127.0.0.1 is a public address
 * (PARITY_EXECUTOR_TEST_PUBLIC), because that is where the stub APIs are. The
 * control plane examines the address a probe reports with its own copy of the
 * rule, and its rule has no such setting: it refuses 127.0.0.1, correctly.
 * So, for these tests only and only while `LOOPBACK.public` is true, the
 * control plane's `classifyAnswer` treats exactly `127.0.0.1` as public too.
 * Every other address keeps its real classification, and one test switches
 * the flag off to show the control plane's check standing on its own.
 * There is no environment variable or request that does this.
 */
const LOOPBACK = vi.hoisted(() => ({ public: true }));
vi.mock('../src/server/managed/address-policy.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/server/managed/address-policy.ts')>();
  return {
    ...actual,
    classifyAnswer: (addresses: readonly string[], extraDenied?: Parameters<typeof actual.classifyAnswer>[1]) => {
      if (!LOOPBACK.public) return actual.classifyAnswer(addresses, extraDenied);
      const others = addresses.filter((address) => address.trim() !== '127.0.0.1');
      return others.length === 0 && addresses.length > 0 ? ({ public: true } as const) : actual.classifyAnswer(others, extraDenied);
    },
  };
});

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
/** A shared-platform name (the Public Suffix List's private section): its authorisation lasts hours. */
const PREVIEW_HOST = 'acme-preview-git-main.vercel.app';
/** A name the test resolver sends to a private address. */
const PRIVATE_HOST = 'internal.acme-shop.com';
const PRIVATE_ADDRESS = '10.0.0.5';
/** A name the test resolver sends to IPv6 loopback, which the test build does NOT treat as public. */
const LOOPBACK6_HOST = 'v6.acme-shop.com';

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
  writeFileSync(path.join(dir, 'leaf.ext'), `subjectAltName=DNS:${BASE_HOST},DNS:${CAND_HOST},DNS:${PREVIEW_HOST},DNS:${PRIVATE_HOST},DNS:${LOOPBACK6_HOST}\nbasicConstraints=CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\n`);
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
  cookie: string | null;
  run: string | null;
}

/** What a stub answers with for one exact path, instead of its JSON API. */
interface Canned {
  status: number;
  headers?: Record<string, string>;
  body?: string;
}

interface Stub {
  server: Server;
  port: number;
  hits: Hit[];
  /** Exact path → a canned answer: the well-known token, a redirect, anything. */
  canned: Map<string, Canned>;
  /** When set, a request without exactly this `Authorization` is answered 401. */
  requireAuthorization: string | null;
}

/** A stub API over TLS. `respond` gets the path and returns the JSON body; `delayMs` slows every answer. */
function stub(respond: (path: string) => unknown, delayMs = 0, bind = '127.0.0.1'): Promise<Stub> {
  const hits: Hit[] = [];
  const self: Pick<Stub, 'canned' | 'requireAuthorization'> = { canned: new Map(), requireAuthorization: null };
  const server = createTlsServer({ key: TLS!.key, cert: TLS!.cert }, (req, res) => {
    hits.push({
      method: req.method ?? '',
      path: req.url ?? '',
      host: req.headers.host ?? '',
      authorization: req.headers.authorization ?? null,
      userAgent: req.headers['user-agent'] ?? null,
      cookie: req.headers.cookie ?? null,
      run: (req.headers['x-parity-run'] as string | undefined) ?? null,
    });
    const canned = self.canned.get(req.url ?? '');
    if (canned) {
      const body = canned.body ?? '';
      res.writeHead(canned.status, { 'content-length': Buffer.byteLength(body), ...canned.headers });
      res.end(body);
      return;
    }
    const refused = self.requireAuthorization !== null && req.headers.authorization !== self.requireAuthorization;
    const body = JSON.stringify(refused ? { error: 'unauthorized' } : respond(req.url ?? ''));
    setTimeout(() => {
      res.writeHead(refused ? 401 : 200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
    }, delayMs);
  });
  return new Promise((resolve) =>
    server.listen(0, bind, () =>
      resolve({
        server,
        port: (server.address() as AddressInfo).port,
        hits,
        canned: self.canned,
        get requireAuthorization() {
          return self.requireAuthorization;
        },
        set requireAuthorization(value: string | null) {
          self.requireAuthorization = value;
        },
      }),
    ),
  );
}

/** Serves a destination's token where the challenge says, as the challenge says. */
function serveChallenge(target: Stub, destination: any): void {
  target.canned.set(new URL(destination.challenge.http.url).pathname, { status: 200, headers: { 'content-type': 'text/plain; charset=utf-8' }, body: `${destination.challenge.http.body}\n` });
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
      PARITY_EXECUTOR_TEST_RESOLVE: `${BASE_HOST}=127.0.0.1;${CAND_HOST}=127.0.0.1;${PREVIEW_HOST}=127.0.0.1;${PRIVATE_HOST}=${PRIVATE_ADDRESS};${LOOPBACK6_HOST}=::1`,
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

function planFor(base: Stub, cand: Stub, paths: string[], auth = true, candidateHost = CAND_HOST): { config: string } {
  const env = (label: string, host: string, port: number, token: string): string => `  ${label}:\n    url: https://${host}:${port}\n${auth ? `    auth:\n      bearer: \${${token}}\n` : ''}`;
  return {
    config:
      `version: 1\nenvironments:\n${env('baseline', BASE_HOST, base.port, 'BASELINE_TOKEN')}${env('candidate', candidateHost, cand.port, 'CANDIDATE_TOKEN')}` +
      // No replays and no identity reads. The credential preflight cannot be switched off in managed execution:
      // before the scenarios, the engine sends some reads of its own to each environment. How many, in which
      // order, and whether one goes without credentials is the engine's business and changes with it: no
      // test here counts them (see `expectAccounted` and `expectOwnCredentialsOnly`).
      `identity:\n  discover: 0\nexecution:\n  nondeterminism_check: "off"\n  concurrency: 1\nsources:\n  - requests:\n${paths.map((p, i) => `      - {name: request-${i}, path: ${p}}\n`).join('')}`,
  };
}

/**
 * The request accounting of a run that ran to its end, without assuming how many reads the
 * credential preflight made: every request the run counted is one the two servers saw, there are
 * at least the `scenarioRequests` its scenarios need, and the total is within the limit the job
 * was signed with.
 */
function expectAccounted(row: any, seen: Hit[], scenarioRequests: number): void {
  expect(Number(row.requests)).toBe(seen.length);
  expect(seen.length).toBeGreaterThanOrEqual(scenarioRequests);
  expect(seen.length).toBeLessThanOrEqual(row.limits.max_requests);
  expect(Number(row.refused_requests)).toBe(0);
}

/**
 * What matters about credentials, whatever the preflight asks and in whatever order:
 *   - every request a server saw carried that environment's own credential or NONE (the engine may ask
 *     an operation once without credentials, to learn whether it answers anyone);
 *   - no request carried any other credential of these tests, in any header or in its path;
 *   - at least one carried the environment's own;
 *   - and EVERY REQUEST OF A SCENARIO carried it. "Its own credential or none" is the rule for the check's
 *     reads only: a run that sent the credential with its check and left it off its scenarios would compare
 *     two anonymous answers and call them the API's.
 * `scenarioPaths` are the paths of the scenarios that ran, in the plan's order; empty when the run was
 * stopped before any. Their requests are the LAST the server saw, in that order: the check comes before any
 * scenario, and these plans run one scenario at a time with nothing replayed afterwards. How many requests
 * came before them is not assumed.
 */
function expectOwnCredentialsOnly(hits: Hit[], own: string, scenarioPaths: string[]): void {
  expect(hits.length).toBeGreaterThan(0);
  for (const hit of hits) {
    expect([null, `Bearer ${own}`]).toContain(hit.authorization);
    expect(hit.cookie).toBeNull();
    const others = JSON.stringify(hit).replaceAll(own, '');
    expect(others).not.toMatch(/tok_e2e_SECRET/);
  }
  expect(hits.some((hit) => hit.authorization === `Bearer ${own}`)).toBe(true);
  expect(hits.length).toBeGreaterThanOrEqual(scenarioPaths.length);
  const ofScenarios = hits.slice(hits.length - scenarioPaths.length);
  expect(ofScenarios.map((hit) => hit.path)).toEqual(scenarioPaths);
  for (const hit of ofScenarios) expect(hit.authorization, `the scenario's own request for ${hit.path}`).toBe(`Bearer ${own}`);
}
const pathsOf = (hits: Hit[]): Set<string> => new Set(hits.map((hit) => hit.path));

const KEYS = newKeys();
let closers: (() => void | Promise<void>)[] = [];

beforeEach(async () => {
  LOOPBACK.public = true;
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

interface WorldOptions {
  delayMs?: number;
  candidateTotal?: number;
  dispatchPublic?: Uint8Array;
  /** How the two origins are verified. `http`: by a probe the real executor carries out. Default: DNS, the local zone. */
  verify?: 'dns' | 'http' | 'none';
  /** The candidate's host name (the same stub answers for it). */
  candidateHost?: string;
}

/** Verifies an origin by the well-known HTTP method: the token is served by `target`, and the real executor fetches it. */
async function verifyByHttp(admin: Actor, url: string, target: Stub): Promise<any> {
  const destination = await challenge(admin, url, 'http');
  serveChallenge(target, destination);
  const accepted = await check(admin, destination.id);
  if (accepted.status !== 202) throw new Error(`the check was not accepted: ${accepted.status} ${JSON.stringify(accepted.body)}`);
  return until(`${url} to be verified by the executor's probe`, async () => {
    const now = await destinationOf(admin, destination.id);
    if (now.last_check && now.status !== 'verified') throw new Error(`the probe did not verify ${url}: ${JSON.stringify(now.last_check)}`);
    return now.status === 'verified' ? now : null;
  });
}

async function world(options: WorldOptions = {}): Promise<World> {
  const admin = await actor();
  await setPlan(admin.orgId, 'pro');
  const project = await createProject(admin);
  const base = await stub((p) => (p.startsWith('/orders') ? { id: 1, total: 10, currency: 'EUR' } : { ok: true }), options.delayMs);
  const cand = await stub((p) => (p.startsWith('/orders') ? { id: 1, total: options.candidateTotal ?? 12, currency: 'EUR' } : { ok: true }), options.delayMs);
  const baseline = `https://${BASE_HOST}:${base.port}`;
  const candidate = `https://${options.candidateHost ?? CAND_HOST}:${cand.port}`;
  const method = options.verify ?? 'dns';
  if (method === 'dns') {
    // The workspace proves control of both origins (DNS method, against the local zone).
    await verified(admin, baseline);
    await verified(admin, candidate);
  }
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
  if (method === 'http') {
    // The workspace proves control of both origins by serving a token; the executor is what fetches it.
    await verifyByHttp(admin, baseline, base);
    await verifyByHttp(admin, candidate, cand);
  }
  return { admin, project, base, cand, control, executor, baseline, candidate };
}

const runs = (w: World): string => `/api/orgs/${w.admin.orgId}/managed/runs`;
const finished = (id: string): Promise<any> => until(`run ${id} to finish`, async () => {
  const row = await runRow(id);
  return row.finished_at !== null ? row : null;
});

describe('what the assertions of this file can see', () => {
  const seen = (path: string, authorization: string | null): Hit => ({ method: 'GET', path, host: `${BASE_HOST}:443`, authorization, userAgent: null, cookie: null, run: 'mrun_x' });
  const own = 'tok_e2e_SECRET_own_0001';
  // What the engine's credential check may send before any scenario: a read with the credential, and the same read without.
  const check = [seen('/orders', `Bearer ${own}`), seen('/orders', null)];

  test('a run that sends the credential with its check and leaves it off its scenarios is noticed', () => {
    expect(() => expectOwnCredentialsOnly([...check, seen('/orders', `Bearer ${own}`), seen('/health', `Bearer ${own}`)], own, ['/orders', '/health'])).not.toThrow();
    // Every request here is "this environment's credential or none", and one carried it. That is not enough:
    expect(() => expectOwnCredentialsOnly([...check, seen('/orders', null), seen('/health', null)], own, ['/orders', '/health'])).toThrow();
    expect(() => expectOwnCredentialsOnly([...check, seen('/orders', `Bearer ${own}`), seen('/health', null)], own, ['/orders', '/health'])).toThrow();
    // A run stopped before any scenario has no scenario request to look at.
    expect(() => expectOwnCredentialsOnly(check, own, [])).not.toThrow();
    // And what it always noticed: another credential, anywhere.
    expect(() => expectOwnCredentialsOnly([...check, seen('/orders', 'Bearer tok_e2e_SECRET_other')], own, [])).toThrow();
  });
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
    // Three scenarios on two environments, and whatever the mandatory credential preflight read before them:
    // every request the run counted is one a server saw, and the total is within the job's limit.
    expectAccounted(row, [...w.base.hits, ...w.cand.hits], 6);
    // Each environment was asked for each of the plan's paths and for nothing else, and the scenarios came
    // last, in the plan's order.
    for (const target of [w.base, w.cand]) {
      expect(pathsOf(target.hits)).toEqual(new Set(['/orders', '/health', '/status']));
      expect(target.hits.slice(-3).map((h) => h.path)).toEqual(['/orders', '/health', '/status']);
    }
    expect(row.failure_reason).toBe('');
    // Each credential reached its own server and only that one, under the name the workspace verified, and
    // each scenario's own request carried it.
    expectOwnCredentialsOnly(w.base.hits, BASE_TOKEN, ['/orders', '/health', '/status']);
    expectOwnCredentialsOnly(w.cand.hits, CAND_TOKEN, ['/orders', '/health', '/status']);
    expect(w.base.hits.every((h) => h.host === `${BASE_HOST}:${w.base.port}` && h.method === 'GET' && h.run === id)).toBe(true);
    expect(w.cand.hits.every((h) => h.host === `${CAND_HOST}:${w.cand.port}` && h.method === 'GET' && h.run === id)).toBe(true);
    expect(w.base.hits[0]!.userAgent).toMatch(/managed execution/);
    // These stubs answer anyone, with or without a credential, so nothing showed that the credentials work.
    // The record must not say they were accepted: either the engine reported its outcomes (and neither is
    // "accepted", nor "rejected": the run was not stopped), or it reported none and nothing is claimed.
    const check = (await call('GET', `${runs(w)}/${id}`, { cookie: w.admin.cookie })).body.run.credential_check;
    if (check !== null) expect(check).toMatchObject({ baseline: 'not_established', candidate: 'not_established' });

    // The report is an ordinary stored run in the project: one difference, the other two unchanged.
    const stored = await call('GET', `/api/orgs/${w.admin.orgId}/runs/${row.run_id}`, { cookie: w.admin.cookie });
    expect(stored.status).toBe(200);
    expect(stored.body.run).toMatchObject({ verdict: 'fail', summary: { total: 3, changed: 1, unchanged: 2, errors: 0 } });
    // Nothing was said about how much to return, so the real executor returned the differences and kept the
    // bodies back: the stored copy says which copy it is, and the difference it shows carries its two values.
    expect(admitted.body.run.share).toBe('differences');
    expect(stored.body.run.coverage).toMatchObject({ shared: 'differences' });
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
    // The run process's time is the meter, and the preflight is part of it: there is one ledger meter and no other charge.
    expect(await query(`SELECT DISTINCT meter FROM x1991.usage_ledger WHERE org_id = $1`, [w.admin.orgId])).toEqual([{ meter: 'runner_second' }]);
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

  test('plain http is refused before anything reaches the executor', async () => {
    const w = await world();
    // The same two servers, asked for over plain http: not a destination.
    const plain = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline.replace('https://', 'http://'), candidate: w.candidate, plan: planFor(w.base, w.cand, ['/orders'], false), max_duration_s: 30 } });
    expect(plain.status).toBe(400);
    expect(plain.body.error).toMatchObject({ code: 'destination_refused', reason: 'plaintext_unsupported' });
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(w.base.hits.length + w.cand.hits.length).toBe(0);
    expect(w.control.answers.filter((a) => a.status >= 400)).toEqual([]);
    expect(new Set(w.control.answers.map((a) => a.path))).toEqual(new Set(['/api/v1/executor/poll']));
  }, 90_000);
});

describe.skipIf(!HAVE_EXECUTOR || !TLS)('verification probes carried out by the real executor', () => {
  const ledgerRows = (): Promise<any[]> => query('SELECT kind FROM x1991.usage_ledger ORDER BY seq');

  test('two destinations are verified by the HTTP token the executor fetched, then a managed run to them is admitted and completes', async () => {
    // A custom domain and a shared-platform preview deployment, neither with any DNS record: only the token is served.
    const w = await world({ verify: 'http', candidateHost: PREVIEW_HOST });
    // The real binary named the capability in a signed poll; nothing in this application's configuration did.
    expect(await query('SELECT capabilities FROM parity.managed_executors')).toEqual([{ capabilities: ['probe'] }]);

    const destinations = (await call('GET', `/api/orgs/${w.admin.orgId}/managed/destinations`, { cookie: w.admin.cookie })).body.destinations as any[];
    const custom = destinations.find((d) => d.host === BASE_HOST);
    const preview = destinations.find((d) => d.host === PREVIEW_HOST);
    expect(custom).toMatchObject({ status: 'verified', method: 'http', shared_platform: false, last_check: { outcome: 'verified' }, pending_check: null });
    expect(preview).toMatchObject({ status: 'verified', method: 'http', shared_platform: true, last_check: { outcome: 'verified' }, pending_check: null });
    // The shared-platform name is authorised for eight hours, the custom domain for thirty days.
    const HOUR = 60 * 60 * 1000;
    expect(Date.parse(preview.verified_until) - Date.parse(preview.last_check.at)).toBe(8 * HOUR);
    expect(Date.parse(custom.verified_until)).toBeGreaterThan(Date.now() + 29 * 24 * HOUR);

    // What the executor sent to verify: ONE request per destination, to the challenge URL, with no credential,
    // under the names that were being verified, announcing what it is.
    for (const [target, destination, host] of [[w.base, custom, BASE_HOST], [w.cand, preview, PREVIEW_HOST]] as const) {
      expect(target.hits).toHaveLength(1);
      const hit = target.hits[0]!;
      expect(hit).toMatchObject({ method: 'GET', path: new URL(destination.challenge.http.url).pathname, host: `${host}:${target.port}`, authorization: null, cookie: null });
      expect(hit.userAgent).toBe('parity-verification/1 (+https://parity.x1991labs.com; destination ownership check)');
      expect(hit.run).toMatch(/^probe:prb_[0-9a-f]{24}$/);
    }
    // The probe rows: the four facts the executor signed, the address it validated and connected to, and nothing of the response.
    const probes = await probeRows();
    expect(probes).toHaveLength(2);
    for (const probe of probes) expect(probe).toMatchObject({ status: 'completed', outcome: 'verified', answered: true, matched: true, address: '127.0.0.1', failure: 'none', executor_id: EXECUTOR_ID });
    // Verification cost nothing: the ledger has no entry at all yet.
    expect(await ledgerRows()).toEqual([]);
    expect(await heldOpen(w.admin.orgId, 'parity')).toBe(0);
    // No DNS question was asked by this application for either origin.
    expect(localDnsZone().queries).toEqual([]);

    // Now the run.
    const admitted = await call('POST', runs(w), {
      cookie: w.admin.cookie,
      body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan: planFor(w.base, w.cand, ['/orders', '/health'], true, PREVIEW_HOST), credentials: { BASELINE_TOKEN: BASE_TOKEN, CANDIDATE_TOKEN: CAND_TOKEN }, max_duration_s: 60, share: 'outline' },
    });
    expect(admitted.status).toBe(201);
    const row = await finished(admitted.body.run.id);
    expect(row).toMatchObject({ status: 'completed', result_status: 'completed', fault: 'none', failure_class: 'none', report_status: 'stored', share: 'outline' });
    // This run asked for the outline: the real executor returned where things differed and no returned value.
    expect((await call('GET', `/api/orgs/${w.admin.orgId}/runs/${row.run_id}`, { cookie: w.admin.cookie })).body.run.coverage).toMatchObject({ shared: 'outline' });
    // After the one probe request to each: the preflight's reads and the scenarios', for the plan's two paths
    // and nothing else, each with its own environment's credential or (a read of the preflight's) none; the
    // scenarios' own requests, which come last, each with the credential.
    const ofRun = { base: w.base.hits.slice(1), cand: w.cand.hits.slice(1) };
    expectAccounted(row, [...ofRun.base, ...ofRun.cand], 4);
    for (const hits of [ofRun.base, ofRun.cand]) {
      expect(pathsOf(hits)).toEqual(new Set(['/orders', '/health']));
      expect(hits.slice(-2).map((h) => h.path)).toEqual(['/orders', '/health']);
      expect(hits.every((h) => h.run === row.id)).toBe(true);
    }
    expectOwnCredentialsOnly(ofRun.base, BASE_TOKEN, ['/orders', '/health']);
    expectOwnCredentialsOnly(ofRun.cand, CAND_TOKEN, ['/orders', '/health']);
    expect(ofRun.cand.every((h) => h.host === `${PREVIEW_HOST}:${w.cand.port}`)).toBe(true);
    // The job carried each destination's own expiry: hours for the preview, days for the custom domain.
    const units = Math.ceil(row.metered_ms! / 1000);
    expect(await ledgerRows()).toEqual([{ kind: 'reservation' }, { kind: 'settlement' }]);
    expect(await spentInPeriod(w.admin.orgId, 'parity', periodOf(Date.now()))).toBe(units * 50);

    // Nothing of what the stubs answered is in the executor's log, and the token is in no log line.
    const log = w.executor.log();
    expect(log).toContain('"event":"probe_finished"');
    expect(log).not.toMatch(/pc1_/);
    expect(log).not.toMatch(/tok_e2e_SECRET/);
    expect(w.control.answers.filter((a) => a.status >= 400)).toEqual([]);
    expect(new Set(w.control.answers.map((a) => a.path))).toEqual(new Set(['/api/v1/executor/poll', '/api/v1/executor/probe-results', '/api/v1/executor/progress', '/api/v1/executor/results']));
  }, 120_000);

  test('a stub that answers the wrong token, redirects, or sits at a forbidden address verifies nothing, and no run is admitted', async () => {
    const w = await world({ verify: 'none' });
    const settled = (id: string): Promise<any> => until(`the check of ${id} to be answered`, async () => {
      const d = await destinationOf(w.admin, id);
      return d.last_check && !d.pending_check ? d : null;
    });
    const probeOf = async (destinationId: string): Promise<any> => (await query('SELECT * FROM parity.managed_probes WHERE destination_id = $1 ORDER BY created_at DESC LIMIT 1', [destinationId]))[0];

    // 1. The wrong token: another challenge's, served where this one's should be.
    const wrong = await challenge(w.admin, w.baseline, 'http');
    w.base.canned.set(new URL(wrong.challenge.http.url).pathname, { status: 200, headers: { 'content-type': 'text/plain' }, body: 'pc1_00000000000000000000000000000000_0000000000000000000000000000000000000000000000000000000000000000\n' });
    expect((await check(w.admin, wrong.id)).status).toBe(202);
    expect(await settled(wrong.id)).toMatchObject({ status: 'pending', last_check: { outcome: 'mismatch' } });
    expect(await probeOf(wrong.id)).toMatchObject({ answered: true, matched: false, failure: 'token_mismatch', outcome: 'mismatch', address: '127.0.0.1' });
    expect(w.base.hits).toHaveLength(1);

    // 2. A redirect, to a URL on the other stub that DOES serve this workspace's token: never followed.
    const redirected = await challenge(w.admin, w.candidate, 'http');
    const path = new URL(redirected.challenge.http.url).pathname;
    w.base.canned.set(path, { status: 200, headers: { 'content-type': 'text/plain' }, body: redirected.challenge.http.body });
    w.cand.canned.set(path, { status: 302, headers: { location: `https://${BASE_HOST}:${w.base.port}${path}`, 'x-marker': 'MARKER_e2e_header' }, body: 'MARKER_e2e_body' });
    expect((await check(w.admin, redirected.id)).status).toBe(202);
    expect(await settled(redirected.id)).toMatchObject({ status: 'pending', last_check: { outcome: 'mismatch' } });
    expect((await destinationOf(w.admin, redirected.id)).last_check.detail).toMatch(/redirect/i);
    expect(await probeOf(redirected.id)).toMatchObject({ answered: true, matched: false, failure: 'redirect', outcome: 'mismatch' });
    expect(w.cand.hits).toHaveLength(1);
    expect(w.base.hits, 'the redirect target was not requested').toHaveLength(1);
    // The same for a redirect to the metadata address.
    await query('DELETE FROM parity.managed_check_counters');
    w.cand.canned.set(path, { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data/', 'x-marker': 'MARKER_e2e_header' }, body: 'MARKER_e2e_body' });
    expect((await check(w.admin, redirected.id)).status).toBe(202);
    await until('the second probe', async () => (await probeRows()).filter((p) => p.destination_id === redirected.id && p.status === 'completed').length === 2);
    expect(await probeOf(redirected.id)).toMatchObject({ failure: 'redirect', matched: false });

    // 3. A name that resolves to a private address, with a server that would serve the token if it were asked.
    const internal = await challenge(w.admin, `https://${PRIVATE_HOST}:${w.base.port}`, 'http');
    serveChallenge(w.base, internal);
    expect((await check(w.admin, internal.id)).status).toBe(202);
    expect(await settled(internal.id)).toMatchObject({ status: 'pending', last_check: { outcome: 'mismatch' } });
    expect(await probeOf(internal.id)).toMatchObject({ answered: false, matched: false, address: null, failure: 'address_not_public', outcome: 'mismatch' });
    // 4. A name that resolves to IPv6 loopback, where a server holding the token really listens: not connected to.
    const canary = await stub(() => ({ canary: true }), 0, '::1');
    closers.push(() => void canary.server.close());
    const v6 = await challenge(w.admin, `https://${LOOPBACK6_HOST}:${canary.port}`, 'http');
    serveChallenge(canary, v6);
    expect((await check(w.admin, v6.id)).status).toBe(202);
    expect(await settled(v6.id)).toMatchObject({ status: 'pending', last_check: { outcome: 'mismatch' } });
    expect(await probeOf(v6.id)).toMatchObject({ answered: false, matched: false, address: null, failure: 'address_not_public' });
    expect(canary.hits, 'the forbidden address was never connected to').toEqual([]);

    // Nothing was verified, so nothing can be run, and nothing was charged for any of it.
    expect(await query(`SELECT id FROM parity.managed_destinations WHERE status = 'verified'`)).toEqual([]);
    const refused = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan: planFor(w.base, w.cand, ['/orders'], false), max_duration_s: 30 } });
    expect(refused.status).toBe(403);
    expect(refused.body.error.code).toBe('destination_not_verified');
    expect(await ledgerRows()).toEqual([]);
    // Every request the stubs saw was a probe's: one each for cases 1 and 2 (twice), none for 3 and 4.
    expect(w.base.hits.length + w.cand.hits.length).toBe(3);
    expect([...w.base.hits, ...w.cand.hits].every((h) => h.authorization === null && h.run?.startsWith('probe:'))).toBe(true);
    // No status, header or body of any answer is in a probe row or in the executor's log.
    const everything = JSON.stringify(await probeRows()) + w.executor.log();
    expect(everything).not.toMatch(/pc1_|MARKER_e2e|location|169\.254|text\/plain|canary/i);
    expect(w.control.answers.filter((a) => a.status >= 400)).toEqual([]);
  }, 120_000);

  test('the control plane examines the reported address itself: a match the executor found at an address that is not public verifies nothing', async () => {
    // The control plane's own rule, unreplaced. The executor (a test build) still believes 127.0.0.1 is public,
    // fetches the right token and reports a match there: exactly what a wrongly configured executor would do.
    LOOPBACK.public = false;
    const w = await world({ verify: 'none' });
    const d = await challenge(w.admin, w.baseline, 'http');
    serveChallenge(w.base, d);
    expect((await check(w.admin, d.id)).status).toBe(202);
    const after = await until('the check to be answered', async () => {
      const now = await destinationOf(w.admin, d.id);
      return now.last_check ? now : null;
    });
    expect(w.base.hits).toHaveLength(1);
    expect(after).toMatchObject({ status: 'pending', last_check: { outcome: 'unavailable' } });
    expect((await probeRows())[0]).toMatchObject({ answered: true, matched: true, address: '127.0.0.1', failure: 'none', outcome: 'unavailable', outcome_code: 'reported_address_not_public' });
    expect(await query(`SELECT action FROM parity.audit_log WHERE action = 'managed.destination.probe_anomaly'`)).toHaveLength(1);
    expect(await query(`SELECT id FROM parity.managed_destinations WHERE status = 'verified'`)).toEqual([]);
  }, 90_000);

  test('a probe signed by a key the real binary does not trust is rejected by it and proves nothing', async () => {
    const w = await world({ verify: 'none', dispatchPublic: newKeys().dispatchPublic });
    const d = await challenge(w.admin, w.baseline, 'http');
    serveChallenge(w.base, d);
    expect((await check(w.admin, d.id)).status).toBe(202);
    // The executor does not trust this control plane's dispatch key: it rejects the probe and sends nothing.
    const closed = await until('the probe to be closed', async () => {
      const probe = (await probeRows())[0];
      return probe && probe.status !== 'queued' && probe.status !== 'dispatched' ? probe : null;
    });
    expect(closed).toMatchObject({ status: 'expired', outcome: 'unavailable', outcome_code: 'rejected', matched: null });
    expect((await destinationOf(w.admin, d.id)).status).toBe('pending');
    expect(w.base.hits).toEqual([]);
    expect(w.executor.log()).toContain('"event":"probe_rejected"');
  }, 90_000);
});

describe.skipIf(!HAVE_EXECUTOR || !TLS)('billing rules with the real executor', () => {
  test('credentials an environment rejects: the real engine stops before any scenario, and the run is billed for the seconds it used', async () => {
    const w = await world();
    // The baseline accepts one token only; the run is given another.
    w.base.requireAuthorization = `Bearer ${BASE_TOKEN}`;
    const paths = Array.from({ length: 30 }, (_, i) => `/orders/${i}`);
    const admitted = await call('POST', runs(w), {
      cookie: w.admin.cookie,
      body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan: planFor(w.base, w.cand, paths), credentials: { BASELINE_TOKEN: 'tok_e2e_SECRET_wrong_0000', CANDIDATE_TOKEN: CAND_TOKEN }, max_duration_s: 300 },
    });
    expect(admitted.status).toBe(201);
    expect(admitted.body.cost).toMatchObject({ status: 'reserved', reserved_micro_usd: 300 * 50 });
    const started = Date.now();
    const row = await finished(admitted.body.run.id);
    // Terminated promptly: seconds, not the five minutes it reserved.
    expect(Date.now() - started).toBeLessThan(20_000);
    // The run stopped before any scenario: the thirty scenarios need sixty requests, and each environment was
    // asked for fewer of the plan's paths than one pass over them asks. (How many reads the check made, and
    // in which order, is the engine's business.) What was counted is what the servers saw.
    expectAccounted(row, [...w.base.hits, ...w.cand.hits], 1);
    expect(w.base.hits.length + w.cand.hits.length).toBeLessThan(60);
    expect(pathsOf(w.base.hits).size).toBeLessThan(30);
    expect(pathsOf(w.cand.hits).size).toBeLessThan(30);
    // Each environment was sent its own credential or none: the wrong token went to the baseline only.
    expectOwnCredentialsOnly(w.base.hits, 'tok_e2e_SECRET_wrong_0000', []);
    expectOwnCredentialsOnly(w.cand.hits, CAND_TOKEN, []);
    // Customer-attributable. The reason names the environment (in this application's words, from the structure
    // of the engine's report), carries the engine's own diagnostic whatever its wording, says what applies in
    // managed execution, and does not pass on the engine's hint at switching the check off.
    expect(row).toMatchObject({ status: 'completed', result_status: 'completed', fault: 'none', failure_class: 'customer', report_status: 'stored' });
    expect(row.failure_reason).toMatch(/^Credentials rejected by the baseline environment before any scenario ran\. \S/);
    expect(row.failure_reason).toMatch(/ In managed execution the credential preflight is mandatory; correct the credentials and start a new run\.$/);
    expect(row.failure_reason.length).toBeGreaterThan('Credentials rejected by the baseline environment before any scenario ran. In managed execution the credential preflight is mandatory; correct the credentials and start a new run.'.length);
    expect(row.failure_reason).not.toContain('execution.preflight');
    expect(row.failure_reason).not.toMatch(/tok_e2e_SECRET/);
    const read = await call('GET', `${runs(w)}/${row.id}`, { cookie: w.admin.cookie });
    expect(read.body.run).toMatchObject({ failure_class: 'customer', failure_reason: row.failure_reason });
    // The record of the check: rejected for the baseline, and the candidate (which answers anyone) not "accepted".
    expect(read.body.run.credential_check).toMatchObject({ baseline: 'rejected', candidate: 'not_established' });
    expect(JSON.stringify(read.body.run.credential_check)).not.toMatch(/tok_e2e_SECRET|execution\.preflight/);
    // Billed for the runner time actually used, rounded up to whole seconds; the rest of the 300 s is released.
    const units = Math.ceil(row.metered_ms! / 1000);
    expect(units).toBeGreaterThanOrEqual(1);
    expect(units).toBeLessThan(20);
    expect(read.body.cost).toMatchObject({ status: 'settled', reserved_units: 300, billed_units: units, billable_micro_usd: units * 50, waived: null });
    expect(await heldOpen(w.admin.orgId, 'parity')).toBe(0);
    expect(await spentInPeriod(w.admin.orgId, 'parity', periodOf(Date.now()))).toBe(units * 50);
    // The stored report is an ordinary run that compared nothing: not a pass.
    const stored = await call('GET', `/api/orgs/${w.admin.orgId}/runs/${row.run_id}`, { cookie: w.admin.cookie });
    expect(stored.status).toBe(200);
    expect(stored.body.run.verdict).not.toBe('pass');
    expect(stored.body.run.summary).toMatchObject({ unchanged: 0, changed: 0 });
  }, 90_000);

  test('a plan that gives the credential check nothing to ask: the real engine runs every scenario with the credentials unchecked, and the run record says so', async () => {
    const w = await world();
    // As above: the baseline accepts one token only, and the run is given another.
    w.base.requireAuthorization = `Bearer ${BASE_TOKEN}`;
    const paths = Array.from({ length: 5 }, (_, i) => `/orders/${i}`);
    // The same kind of plan, except that every read says which status it expects. The engine's check is made
    // with reads that do not, so it has nothing to ask here, although the setting is on.
    const plan = { config: planFor(w.base, w.cand, paths).config.replace(/(path: [^}\n]+)\}/g, '$1, expect: {status: 200}}') };
    expect(plan.config).toContain('- {name: request-4, path: /orders/4, expect: {status: 200}}\n');
    expect(planPreflight(plan.config)).toBe('on');
    const admitted = await call('POST', runs(w), {
      cookie: w.admin.cookie,
      body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan, credentials: { BASELINE_TOKEN: 'tok_e2e_SECRET_wrong_0000', CANDIDATE_TOKEN: CAND_TOKEN }, max_duration_s: 60 },
    });
    expect(admitted.status).toBe(201);
    const row = await finished(admitted.body.run.id);
    // Not stopped: each environment was asked for every scenario, in the plan's order, and for nothing before them.
    expect(row).toMatchObject({ status: 'completed', result_status: 'completed', fault: 'none', failure_class: 'none', report_status: 'stored' });
    for (const target of [w.base, w.cand]) expect(target.hits.map((h) => h.path)).toEqual(paths);
    expectAccounted(row, [...w.base.hits, ...w.cand.hits], 10);
    expectOwnCredentialsOnly(w.base.hits, 'tok_e2e_SECRET_wrong_0000', paths);
    expectOwnCredentialsOnly(w.cand.hits, CAND_TOKEN, paths);
    // The record says what did not happen, in words the customer can act on, and never "accepted".
    const read = await call('GET', `${runs(w)}/${row.id}`, { cookie: w.admin.cookie });
    expect(read.body.run.credential_check).toEqual({ baseline: 'not_checked', candidate: 'not_checked', message: CREDENTIALS_NOT_CHECKED });
    expect(read.body.run.failure_reason).toBeNull();
    // Billed for the time the scenarios took, like any run.
    const units = Math.ceil(row.metered_ms! / 1000);
    expect(units).toBeGreaterThanOrEqual(1);
    expect(read.body.cost).toMatchObject({ status: 'settled', reserved_units: 60, billed_units: units, billable_micro_usd: units * 50, waived: null });
    expect(await heldOpen(w.admin.orgId, 'parity')).toBe(0);
    // The stored report shows what the scenarios found: the baseline refused each of them. Not a pass.
    const stored = await call('GET', `/api/orgs/${w.admin.orgId}/runs/${row.run_id}`, { cookie: w.admin.cookie });
    expect(stored.status).toBe(200);
    expect(stored.body.run.verdict).not.toBe('pass');
    expect(stored.body.run.summary).toMatchObject({ total: 5, unchanged: 0 });
    expect(JSON.stringify([read.body, await query('SELECT * FROM parity.managed_runs')])).not.toMatch(/tok_e2e_SECRET/);
  }, 90_000);

  test('a plan that switches the preflight off never reaches the executor; a run without budget makes no request at all', async () => {
    const w = await world();
    const plan = { config: planFor(w.base, w.cand, ['/orders'], false).config.replace('execution:\n', 'execution:\n  preflight: false\n') };
    const off = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan, max_duration_s: 30 } });
    expect(off.status).toBe(400);
    expect(off.body.error.code).toBe('preflight_required');

    // Room for ten runner-seconds; the run asks for sixty.
    expect((await call('PUT', `/api/orgs/${w.admin.orgId}/managed-usage/limit`, { cookie: w.admin.cookie, body: { limit_micro_usd: 10 * 50 } })).status).toBe(200);
    const broke = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan: planFor(w.base, w.cand, ['/orders'], false), max_duration_s: 60 } });
    expect(broke.status).toBe(402);
    expect(broke.body.error.code).toBe('spending_limit_reached');
    // The executor keeps polling and is given nothing: not one request reaches either API, preflight included.
    const polls = w.control.answers.length;
    await until('three more polls', async () => w.control.answers.length >= polls + 3);
    expect(w.base.hits.length + w.cand.hits.length).toBe(0);
    expect(await query('SELECT id FROM parity.managed_runs')).toEqual([]);
    expect(await heldOpen(w.admin.orgId, 'parity')).toBe(0);
    expect(new Set(w.control.answers.map((a) => a.path))).toEqual(new Set(['/api/v1/executor/poll']));
  }, 90_000);

  test.each([
    ['admission reads a line break differently', (config: string) => config.replace('execution:\n  nondeterminism_check: "off"\n  concurrency: 1\n', 'execution:\u2028  preflight: false\n'), 'on'],
    ['a plan exceeds the admission reader budget', (config: string) => {
      const vars = Array.from({ length: 10_000 }, (_, i) => `      item${i}: ready\n`).join('');
      return config.replace('  baseline:\n', `  baseline:\n    variables:\n${vars}`).replace('execution:\n', 'execution:\n  preflight: false\n');
    }, 'unreadable'],
  ] as const)('a plan only the executor can refuse sends nothing and costs nothing when %s', async (_name, disablePreflight, admissionVerdict) => {
    const w = await world();
    const plan = { config: disablePreflight(planFor(w.base, w.cand, ['/orders'], false).config) };
    expect(plan.config).toContain('preflight: false');
    expect(planPreflight(plan.config)).toBe(admissionVerdict);
    const admitted = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan, max_duration_s: 30 } });
    expect(admitted.status).toBe(201);
    const row = await finished(admitted.body.run.id);
    expect(row).toMatchObject({ status: 'refused', fault: 'job', refusal: 'preflight_disabled', failure_class: 'customer' });
    expect(row.failure_reason).toContain('the credential preflight is mandatory');
    expect(w.base.hits.length + w.cand.hits.length).toBe(0);
    expect((await call('GET', `${runs(w)}/${row.id}`, { cookie: w.admin.cookie })).body.cost).toMatchObject({ billed_units: 0, billable_micro_usd: 0 });
    expect(await heldOpen(w.admin.orgId, 'parity')).toBe(0);
  }, 90_000);

  test('an eight-hour authorisation that runs out during a run: the real executor stops sending at that moment, and the time used is billed', async () => {
    const w = await world({ verify: 'http', candidateHost: PREVIEW_HOST, delayMs: 200 });
    const preview = (await query<any>('SELECT * FROM parity.managed_destinations WHERE host = $1', [PREVIEW_HOST]))[0]!;
    // As if the preview had been verified eight hours ago less four seconds: valid now, at admission and at hand-out.
    const HOUR = 60 * 60 * 1000;
    const last = Date.now() - 8 * HOUR + 4_000;
    await query('UPDATE parity.managed_destinations SET last_verified_at = $2, verified_at = $2 WHERE id = $1', [preview.id, last]);
    const expiresAt = last + 8 * HOUR;
    const probeHits = { base: w.base.hits.length, cand: w.cand.hits.length };
    const paths = Array.from({ length: 40 }, (_, i) => `/item-${i}`);
    const admitted = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan: planFor(w.base, w.cand, paths, false, PREVIEW_HOST), max_duration_s: 120 } });
    expect(admitted.status).toBe(201);
    const row = await finished(admitted.body.run.id);
    // Stopped by the executor at the moment the authorisation ended: the plan needed about nine seconds.
    expect(row).toMatchObject({ status: 'limit_exceeded', result_status: 'limit_exceeded', limit_kind: 'verification_expired', fault: 'none', failure_class: 'customer' });
    expect(row.failure_reason).toMatch(/verification of a destination expired during the run/);
    expect(row.finished_at! - expiresAt).toBeLessThan(6_000);
    const sent = w.base.hits.length + w.cand.hits.length - probeHits.base - probeHits.cand;
    expect(sent).toBeGreaterThan(0);
    // Not the whole plan: its forty scenarios alone need eighty requests.
    expect(sent).toBeLessThan(2 * 40);
    // Nothing is sent to either destination afterwards.
    await new Promise((resolve) => setTimeout(resolve, 1_000));
    expect(w.base.hits.length + w.cand.hits.length - probeHits.base - probeHits.cand).toBe(sent);
    // Billed for the time used; the rest of the reservation is released.
    const cost = (await call('GET', `${runs(w)}/${row.id}`, { cookie: w.admin.cookie })).body.cost;
    expect(cost).toMatchObject({ status: 'settled', waived: null });
    expect(cost.billed_units).toBeGreaterThanOrEqual(1);
    expect(cost.billed_units).toBeLessThan(15);
    expect(await heldOpen(w.admin.orgId, 'parity')).toBe(0);
    // And the next run is refused at admission: the authorisation has expired.
    const again = await call('POST', runs(w), { cookie: w.admin.cookie, body: { project: w.project.id, baseline: w.baseline, candidate: w.candidate, plan: planFor(w.base, w.cand, ['/orders'], false, PREVIEW_HOST), max_duration_s: 30 } });
    expect(again.status).toBe(403);
    expect(again.body.error.code).toBe('destination_expired');
  }, 120_000);
});

describe.skipIf(!existsSync(VECTORS_BIN))('the crate\'s own verifier accepts what is signed and sealed here', () => {
  test('a job, its sealed credentials, a cancellation and a verification probe made in TypeScript pass JobVerifier', () => {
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
        share: 'outline',
        plan: { config: 'version: 1\n# "é" \\ ☃\n', files: { 'b.yaml': 'b', 'a/x.yaml': 'a' } },
        sealed_credentials: sealed,
      }),
      keys.dispatchSeed,
    );
    const cancel = signEnvelope('cancel', cancelPayload({ version: 1, job_id: jobId, executor_id: EXECUTOR_ID, issued_at: now, expires_at: now + 60 }), keys.dispatchSeed);
    // A verification probe, signed as probe-dispatch.ts signs one.
    const token = 'pc1_0123456789abcdef0123456789abcdef_check';
    const probeId = `prb_${randomHex(12)}`;
    const probe = signEnvelope(
      'probe',
      probePayload({ version: PROBE_VERSION, probe_id: probeId, tenant_id: 'org_check', executor_id: EXECUTOR_ID, issued_at: now, expires_at: now + 60, nonce: randomHex(16), origin: { scheme: 'https', host: 'preview-git-main-acme.vercel.app', port: 8443 }, challenge_id: 'ab'.repeat(16), expected_body_sha256: sha256Hex(utf8(token)), timeout_ms: 5000, max_body_bytes: 1024 }),
      keys.dispatchSeed,
    );
    const dir = mkdtempSync(path.join(tmpdir(), 'parity-check-'));
    const file = path.join(dir, 'input.json');
    writeFileSync(file, JSON.stringify({ dispatch_public: b64(keys.dispatchPublic), sealing_secret: b64(keys.sealingSecret), executor_id: EXECUTOR_ID, now, job, cancel, probe, credentials: values }));
    try {
      const out = spawnSync(VECTORS_BIN, ['check', file], { encoding: 'utf8' });
      expect(out.stderr).toBe('');
      // The crate's verifier admitted the job and the probe, each once, and neither as the other.
      expect(JSON.parse(out.stdout)).toEqual({
        ok: true,
        job_id: jobId,
        tenant_id: 'org_check',
        destinations: 1,
        credentials: 2,
        probe: { probe_id: probeId, tenant_id: 'org_check', host: 'preview-git-main-acme.vercel.app', port: 8443, challenge_id: 'ab'.repeat(16), expected_body_sha256: sha256Hex(utf8(token)) },
      });
      // And it does refuse: the same input with the wrong dispatch key.
      writeFileSync(file, JSON.stringify({ dispatch_public: b64(newKeys().dispatchPublic), sealing_secret: b64(keys.sealingSecret), executor_id: EXECUTOR_ID, now, job, cancel, probe, credentials: values }));
      const refused = spawnSync(VECTORS_BIN, ['check', file], { encoding: 'utf8' });
      expect(refused.status).toBe(1);
      expect(refused.stderr).toMatch(/job refused: UnknownKey/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
