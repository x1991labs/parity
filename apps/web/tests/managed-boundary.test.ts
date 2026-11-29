/**
 * The control plane opens no connection to a host a customer named.
 *
 * Owner, 28 November 2026: "Move destination verification into the hardened
 * executor. Do not accept DNS rebinding exposure in the control plane, even
 * for a single unauthenticated GET." and "Discovery, verification and
 * comparison requests must share the same enforced outbound security
 * boundary."
 *
 * Three kinds of evidence, none of which is a proof about a deployment:
 *
 *   1. STATIC. Every place in this application (and the email package it
 *      sends through) that can open an outbound connection is on a list in
 *      this file, with where it connects. A new one fails the test until
 *      somebody classifies it. None of them takes its destination from a
 *      customer.
 *   2. BEHAVIOURAL. With `fetch` and socket connections recorded, every
 *      managed route is exercised with customer host names: verification by
 *      both methods, a run from admission to result, the periodic job. The
 *      only outbound requests are to the configured DNS resolver.
 *   3. CONFIGURATION. There is no setting that makes this application fetch
 *      the well-known URL, and with an executor that names no `probe`
 *      capability in its poll, the HTTP method verifies nothing.
 */
import { readFileSync, readdirSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { runCron } from '../src/server/cron.ts';
import { query } from '../src/server/db.ts';
import { setInternalTokenForTests } from '../src/server/queue-protocol.ts';
import { ROUTE_PATTERNS, actor, call, createProject, makeReport, resetDb, setPlan, shutdown, type Actor } from './helpers.ts';
import { challenge, check, connectProbeExecutor, destinationOf, destinationsPath, enableManaged, executorRound, newKeys, openJob, poll, pollProbes, postResult, probeRows, serveToken, standInWeb } from './managed-helpers.ts';

const KEYS = newKeys();
const WEB = path.resolve(import.meta.dirname, '..');
const REPO = path.resolve(WEB, '../..');
const RESOLVER = 'https://resolver.parity-test.example/dns-query';

beforeEach(async () => {
  await resetDb();
  enableManaged(KEYS);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
afterAll(shutdown);

// ---- 1. static ------------------------------------------------------------------------------------

/** Anything that can open a connection from server-side or shared code. */
const OUTBOUND = [
  /\bfetch\s*\(/, // the platform's fetch, called directly
  /\b(fetcher|fetchImpl|doFetch)\s*\(/, // an injected fetch being called
  /\bnew\s+(WebSocket|EventSource|XMLHttpRequest)\b/,
  /\bsendBeacon\s*\(/,
  /(from\s+|require\(\s*|import\(\s*)['"](node:)?(net|tls|http|https|http2|dns|dgram)['"]/,
  /cloudflare:sockets/,
  /\.connect\s*\(/,
  // Client libraries that speak to a service themselves.
  /['"]aws4fetch['"]/,
  /import\(\s*['"]pg['"]\s*\)|from\s+['"]pg['"]/,
  /['"]@clerk\/nextjs\/server['"]/,
  /['"](undici|axios|got|node-fetch|ky|superagent)['"]/,
];

/** Every file that matches, and where its connections go. Nothing here takes a destination from a customer. */
const KNOWN_OUTBOUND: Record<string, string> = {
  'apps/web/cloudflare/worker.ts': 'inbound: hands the request to the application (`app.fetch`), opens nothing',
  'apps/web/src/components/site/docs-search.tsx': 'browser → this application\'s own /docs/search-index.json',
  'apps/web/src/lib/api-client.ts': 'browser → this application\'s own /api (relative paths)',
  'apps/web/src/lib/demo/data.ts': 'browser → this application\'s own /demo/data/*.json',
  'apps/web/src/proxy.ts': 'Clerk middleware: Clerk\'s API, from CLERK_SECRET_KEY',
  'apps/web/src/server/adapters/analytics/posthog.ts': 'PostHog, the operator\'s configured host',
  'apps/web/src/server/adapters/billing/stripe.ts': 'Stripe, the operator\'s configured API base',
  'apps/web/src/server/adapters/blob/r2.ts': 'Cloudflare R2, the operator\'s configured endpoint and bucket',
  'apps/web/src/server/adapters/database/pg.ts': 'PostgreSQL, DATABASE_URL',
  'apps/web/src/server/adapters/dns/index.ts': 'the DNS-over-HTTPS resolver, PARITY_MANAGED_DOH_URL: a customer host name is a query parameter, never the destination',
  'apps/web/src/server/adapters/identity/clerk.ts': 'Clerk\'s API, from CLERK_SECRET_KEY',
  'packages/email/src/providers/resend.ts': 'Resend\'s API',
};

/** The code of a file without its comments: a comment that mentions `fetch(` opens no connection. */
function code(file: string): string {
  return readFileSync(file, 'utf8')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|\s)\/\/.*$/gm, '$1');
}

function sourceFiles(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name.startsWith('.')) continue;
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) sourceFiles(full, out);
    else if (/\.(ts|tsx|mts|mjs|js)$/.test(name) && !/\.d\.ts$/.test(name)) out.push(full);
  }
  return out;
}

describe('where this application can open a connection', () => {
  const roots = [path.join(WEB, 'src'), path.join(WEB, 'cloudflare'), path.join(REPO, 'packages/email/src')];
  const files = roots.flatMap((root) => sourceFiles(root));

  test('every outbound call site is known, and none is new', () => {
    expect(files.length).toBeGreaterThan(100);
    const found = files
      .filter((file) => OUTBOUND.some((pattern) => pattern.test(code(file))))
      .map((file) => path.relative(REPO, file))
      .sort();
    expect(found).toEqual(Object.keys(KNOWN_OUTBOUND).sort());
  });

  test('the HTTP probe adapter is gone, and nothing under server/managed or its routes can make a request', () => {
    expect(() => statSync(path.join(WEB, 'src/server/adapters/probe'))).toThrow();
    const managed = files.filter((file) => /\/server\/managed\/|\/api\/v1\/executor\/|\/api\/orgs\/\[org\]\/managed\/|\/api\/internal\/managed\//.test(file));
    expect(managed.length).toBeGreaterThan(15);
    for (const file of managed) {
      const text = code(file);
      expect(OUTBOUND.some((pattern) => pattern.test(text)), path.relative(REPO, file)).toBe(false);
      // The one network port the managed code may use is the DNS resolver, and only verification.ts does.
      const adapters = [...text.matchAll(/from\s+['"]([^'"]*adapters\/[^'"]+)['"]/g)].map((m) => m[1]!.replace(/^.*adapters\//, ''));
      const allowed = file.endsWith('/managed/verification.ts') ? ['dns/index.ts'] : file.endsWith('/managed/executor.ts') ? ['ratelimit/index.ts'] : [];
      expect(adapters, path.relative(REPO, file)).toEqual(allowed);
    }
  });

  test('the DNS adapter builds its URL from the operator\'s setting; the name asked about can only ever be a query parameter', () => {
    const text = readFileSync(path.join(WEB, 'src/server/adapters/dns/index.ts'), 'utf8');
    expect(text).toContain('const url = new URL(resolver);');
    // The name is validated first (`queryName`), and only ever set as a query parameter.
    expect(text).toContain("url.searchParams.set('name', asked);");
    expect(text).toContain('const asked = queryName(name);');
    expect(text).toContain("redirect: 'error'");
    // One call site, with that URL.
    expect(text.match(/\bfetcher\s*\(/g)).toHaveLength(1);
    expect(text).toContain('await fetcher(url, {');
  });

  test('no setting exists that would make this application fetch a well-known URL', () => {
    for (const file of ['src/server/env.ts', '.env.example', 'wrangler.jsonc']) {
      const text = readFileSync(path.join(WEB, file), 'utf8');
      expect(text, file).not.toMatch(/PARITY_MANAGED_HTTP_PROBE|httpProbe/);
    }
  });
});

// ---- 2. behavioural -------------------------------------------------------------------------------

interface Recorder {
  fetches: URL[];
  sockets: string[];
}

/**
 * Records every `fetch` and every socket connection made from here on. The
 * resolver is answered from `answers`; any other `fetch` fails as a network
 * error would, after being recorded.
 */
function record(answers: (name: string, type: string) => unknown): Recorder {
  const recorder: Recorder = { fetches: [], sockets: [] };
  vi.stubGlobal('fetch', async (input: RequestInfo | URL): Promise<Response> => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    recorder.fetches.push(url);
    if (url.origin + url.pathname !== RESOLVER) throw new TypeError('fetch failed');
    return new Response(JSON.stringify(answers(url.searchParams.get('name') ?? '', url.searchParams.get('type') ?? '')), { headers: { 'content-type': 'application/dns-json' } });
  });
  const database = process.env.PARITY_TEST_DATABASE_URL ? new URL(process.env.PARITY_TEST_DATABASE_URL) : null;
  const connect = net.Socket.prototype.connect;
  vi.spyOn(net.Socket.prototype, 'connect').mockImplementation(function (this: net.Socket, ...original: unknown[]) {
    let args = original;
    // `net.connect` hands over its arguments already normalised: `[[options, callback]]`.
    if (Array.isArray(args[0])) args = args[0] as unknown[];
    const first = args[0] as { host?: string; port?: number; path?: string } | number | string;
    const where = typeof first === 'object' && first !== null ? `${first.host ?? first.path ?? 'localhost'}:${first.port ?? ''}` : `${typeof args[1] === 'string' ? args[1] : 'localhost'}:${String(first)}`;
    // The database is the one place this process connects to.
    if (!database || where !== `${database.hostname}:${database.port}`) recorder.sockets.push(where);
    return (connect as (...a: unknown[]) => net.Socket).apply(this, original);
  });
  return recorder;
}

const CUSTOMER_HOSTS = ['api.customer-co.com', 'staging.customer-co.com', 'customer-app-git-main-team.vercel.app', 'customer-api.herokuapp.com'];

async function proAdmin(): Promise<Actor> {
  const admin = await actor();
  await setPlan(admin.orgId, 'pro');
  return admin;
}

describe('with every outbound request recorded', () => {
  test('the recorder sees a fetch and a socket when there is one (a control for the tests below)', async () => {
    const recorder = record(() => ({ Status: 2 }));
    await fetch('https://staging.customer-co.com/.well-known/parity-challenge/x').catch(() => undefined);
    await new Promise<void>((resolve) => {
      const socket = net.connect({ host: '127.0.0.1', port: 9 });
      socket.on('error', () => resolve());
      socket.on('connect', () => {
        socket.destroy();
        resolve();
      });
    });
    expect(recorder.fetches.map(String)).toEqual(['https://staging.customer-co.com/.well-known/parity-challenge/x']);
    expect(recorder.sockets).toEqual(['127.0.0.1:9']);
  });

  test('verification by both methods, a run from admission to result, and the periodic job contact only the DNS resolver', async () => {
    process.env.PARITY_MANAGED_DNS = 'doh';
    process.env.PARITY_MANAGED_DOH_URL = RESOLVER;
    const admin = await proAdmin();
    const project = await createProject(admin);
    const txt = new Map<string, string>();
    const recorder = record((name, type) => {
      if (type === 'TXT') return txt.has(name) ? { Status: 0, Answer: [{ type: 16, data: `"${txt.get(name)}"` }] } : { Status: 3 };
      if (type === 'A') return { Status: 0, Answer: [{ type: 1, data: '93.184.216.34' }] };
      return { Status: 0 };
    });

    // DNS method, a custom domain: the resolver is asked; the host is not.
    const dns = await challenge(admin, 'https://api.customer-co.com', 'dns');
    txt.set(dns.challenge.dns.name, dns.challenge.dns.value);
    expect((await check(admin, dns.id)).body.destination.status).toBe('verified');

    // HTTP method, a custom domain and two shared-platform names: with an executor that names no capability nothing happens at all…
    const http = [await challenge(admin, 'https://staging.customer-co.com', 'http'), await challenge(admin, 'https://customer-app-git-main-team.vercel.app', 'http'), await challenge(admin, 'https://customer-api.herokuapp.com', 'http')];
    await poll(KEYS);
    for (const d of http) expect((await check(admin, d.id)).status).toBe(503);
    // …and with an executor that carries out probes, the executor is the one that asks.
    await connectProbeExecutor(KEYS);
    for (const d of http) {
      serveToken(d);
      expect((await check(admin, d.id)).status).toBe(202);
    }
    await executorRound(KEYS);
    for (const d of http) expect((await destinationOf(admin, d.id)).status).toBe('verified');
    expect(standInWeb().requests.map((r) => new URL(r.url).hostname).sort()).toEqual(['customer-api.herokuapp.com', 'customer-app-git-main-team.vercel.app', 'staging.customer-co.com']);

    // A run: admitted, handed out, its result and report stored.
    const run = await call('POST', `/api/orgs/${admin.orgId}/managed/runs`, {
      cookie: admin.cookie,
      body: { project: project.id, baseline: 'https://api.customer-co.com', candidate: 'https://customer-app-git-main-team.vercel.app', plan: { config: 'version: 1\n' }, credentials: { TOKEN: 'tok_boundary_secret' }, max_duration_s: 5 },
    });
    expect(run.status).toBe(201);
    const job = openJob(KEYS, (await pollProbes(KEYS)).body.jobs[0]);
    expect((await postResult(KEYS, job, { report: makeReport() })).body).toMatchObject({ accepted: true });
    await call('GET', `/api/orgs/${admin.orgId}/managed/runs/${run.body.run.id}`, { cookie: admin.cookie });
    await call('POST', `/api/orgs/${admin.orgId}/managed/runs/${run.body.run.id}/cancel`, { cookie: admin.cookie });

    // The periodic job, with everything overdue.
    await query('UPDATE parity.managed_destinations SET last_checked_at = $1', [Date.now() - 9 * 24 * 60 * 60 * 1000]);
    setInternalTokenForTests('cron-token');
    const cron = await runCron(new Request('http://localhost/api/internal/cron', { method: 'POST', headers: { authorization: 'Bearer cron-token' } }));
    expect(cron.managed).toMatchObject({ destinations_rechecked: 1, probes_queued: 1 });
    await executorRound(KEYS);
    await call('DELETE', `${destinationsPath(admin)}/${dns.id}`, { cookie: admin.cookie });

    // Everything this process sent anywhere:
    expect(recorder.fetches.length).toBeGreaterThanOrEqual(6);
    for (const url of recorder.fetches) {
      expect(url.origin + url.pathname).toBe(RESOLVER);
      expect(CUSTOMER_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`))).toBe(false);
    }
    // The resolver was only ever asked about the DNS-method destination: for the HTTP method this side asks nothing.
    expect([...new Set(recorder.fetches.map((url) => url.searchParams.get('name')))].sort()).toEqual(['_parity-challenge.api.customer-co.com', 'api.customer-co.com']);
    expect(recorder.sockets).toEqual([]);
  });

  test('every managed route, called by an administrator with customer host names, sends no request of its own', async () => {
    const admin = await proAdmin();
    const project = await createProject(admin);
    await connectProbeExecutor(KEYS);
    const d = await challenge(admin, 'https://staging.customer-co.com', 'http');
    const recorder = record(() => ({ Status: 2 }));
    const managed = ROUTE_PATTERNS.filter((pattern) => readFileSync(new URL(`../src/app${pattern}/route.ts`, import.meta.url), 'utf8').includes('@/server/managed/') && pattern.startsWith('/api/orgs/'));
    expect(managed).toHaveLength(6);
    const bodies: Record<string, unknown>[] = [
      { url: 'https://customer-api.herokuapp.com', method: 'http' },
      { url: 'https://customer-app-git-main-team.vercel.app', method: 'http' },
      { url: 'http://api.customer-co.com', method: 'http' },
      { url: 'https://api.customer-co.com/.well-known/x', method: 'http' },
      { project: project.id, baseline: 'https://staging.customer-co.com', candidate: 'https://customer-api.herokuapp.com', plan: { config: 'version: 1\n' } },
    ];
    for (const pattern of managed) {
      const where = pattern.replace('[org]', admin.orgId).replace('[destination]', d.id).replace('[run]', 'mrun_none');
      for (const method of ['GET', 'POST', 'DELETE']) {
        for (const body of method === 'POST' ? bodies : [undefined]) {
          await call(method, where, { cookie: admin.cookie, ...(body ? { body } : {}) }).catch(() => undefined);
        }
      }
    }
    expect(recorder.fetches).toEqual([]);
    expect(recorder.sockets).toEqual([]);
    expect(standInWeb().requests).toEqual([]);
  });
});

// ---- 3. configuration -----------------------------------------------------------------------------

describe('without an executor that carries out probes', () => {
  test('no configuration makes the HTTP method verify anything', async () => {
    const admin = await proAdmin();
    const recorder = record(() => ({ Status: 2 }));
    // Settings that used to select a probe, and ones somebody might try.
    Object.assign(process.env, { PARITY_MANAGED_HTTP_PROBE: 'fetch', PARITY_MANAGED_PROBE: 'fetch', PARITY_MANAGED_VERIFY_HTTP: '1', PARITY_MANAGED_DNS: 'doh', PARITY_MANAGED_DOH_URL: RESOLVER });
    // An executor that predates probes: it polls, signs correctly, and names no capability.
    expect((await poll(KEYS)).status).toBe(204);
    for (const url of ['https://staging.customer-co.com', 'https://customer-app-git-main-team.vercel.app', 'https://customer-api.herokuapp.com']) {
      const d = await challenge(admin, url, 'http');
      serveToken(d);
      for (let i = 0; i < 3; i++) {
        const res = await check(admin, d.id);
        expect(res.status, url).toBe(503);
        expect(res.body.error.code, url).toBe('verification_probe_unavailable');
      }
      expect((await destinationOf(admin, d.id)).status, url).toBe('pending');
    }
    // A capability cannot be claimed without the executor's key.
    const impostor = newKeys();
    expect((await poll(KEYS, { seed: impostor.executorSeed, capabilities: ['probe'] })).status).toBe(401);
    const d = (await call('GET', destinationsPath(admin), { cookie: admin.cookie })).body.destinations[0];
    expect((await check(admin, d.id)).status).toBe(503);

    expect(await probeRows()).toEqual([]);
    expect(recorder.fetches).toEqual([]);
    expect(recorder.sockets).toEqual([]);
    expect(standInWeb().requests).toEqual([]);
    expect(await query(`SELECT id FROM parity.managed_destinations WHERE status = 'verified'`)).toEqual([]);
  });
});
