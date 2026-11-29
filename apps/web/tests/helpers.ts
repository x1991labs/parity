/**
 * Test harness. Every test file gets its own in-memory PGlite database with
 * the real migrations applied, the local identity provider, the Postgres blob
 * store, the local billing provider and the local email provider — no
 * credentials, no network. Set PARITY_TEST_DATABASE_URL to run the same suite
 * against a real (local, disposable!) PostgreSQL through the `pg` driver —
 * run with --no-file-parallelism in that case. Tests that only mean something
 * on real PostgreSQL are skipped without it; PARITY_TEST_REQUIRE_POSTGRES=1
 * (set in CI) turns that skip into a failure.
 *
 * Requests go through the real route handlers in src/app/api.
 */
for (const name of Object.keys(process.env)) {
  if (/^(CLERK_|NEXT_PUBLIC_CLERK_|STRIPE_|R2_|POSTHOG_|RESEND_|PARITY_|EMAIL_|BILLING_|ANALYTICS_|BLOB_|CRON_)/.test(name) && name !== 'PARITY_TEST_DATABASE_URL' && name !== 'PARITY_TEST_REQUIRE_POSTGRES') {
    delete process.env[name];
  }
}
process.env.PARITY_AUTH = 'local';
// Never a remote database from tests: only the explicit test URL is honoured.
if (process.env.PARITY_TEST_DATABASE_URL) {
  process.env.DATABASE_URL = process.env.PARITY_TEST_DATABASE_URL;
  process.env.PARITY_DB_SSL = 'disable';
} else {
  delete process.env.DATABASE_URL;
  process.env.PARITY_PGLITE_DIR = 'memory://';
}
process.env.PARITY_DATA_KEY = Buffer.alloc(32, 7).toString('base64');
process.env.EMAIL_PROVIDER = 'local';

import { createHmac } from 'node:crypto';
import type { Report, ScenarioResult, StepResult, Difference } from '@x1991/parity-report';
import { clearLocalOutbox } from '@x1991/email';
import type { AuthContext } from '../src/server/access.ts';
import { authFromSession } from '../src/server/access.ts';
import { setAnalyticsForTests } from '../src/server/adapters/analytics/index.ts';
import { setStripeApiForTests } from '../src/server/adapters/billing/index.ts';
import { setBlobStoreForTests } from '../src/server/adapters/blob/index.ts';
import { setBindingsForTests } from '../src/server/adapters/cloudflare/index.ts';
import { resetLocalDns, setDnsResolverForTests } from '../src/server/adapters/dns/index.ts';
import { setEmailProviderForTests } from '../src/server/adapters/email/index.ts';
import { setClerkBackendForTests } from '../src/server/adapters/identity/index.ts';
import { sessionFromDevData } from '../src/server/adapters/identity/local.ts';
import { resetRateLimits } from '../src/server/adapters/ratelimit/index.ts';
import { flushBackground } from '../src/server/background.ts';
import { setSubscription } from '../src/server/billing.ts';
import { closeDb, exec, getDb, query } from '../src/server/db.ts';
import { applyMigrations } from '../src/server/migrate.ts';
import { setInternalTokenForTests } from '../src/server/queue-protocol.ts';

export const ORIGIN = 'http://localhost:3000';
const BASE_ENV = { ...process.env };

type RouteModule = Partial<Record<string, (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>>>;
const modules = import.meta.glob<RouteModule>('../src/app/api/**/route.ts');
const routes = Object.entries(modules)
  .map(([file, load]) => {
    const pattern = file.replace('../src/app', '').replace(/\/route\.ts$/, '');
    const names: string[] = [];
    const regex = new RegExp(
      `^${pattern.replace(/\[([a-z]+)\]/g, (_m, name: string) => {
        names.push(name);
        return '([^/]+)';
      })}$`,
    );
    return { regex, names, load, pattern };
  })
  // Static segments win over dynamic ones, like in Next.
  .sort((a, b) => a.names.length - b.names.length);
export const ROUTE_PATTERNS = routes.map((r) => r.pattern).sort();

/** HTTP methods a route file exports. */
export async function routeMethods(pattern: string): Promise<string[]> {
  const mod = await routes.find((r) => r.pattern === pattern)!.load();
  return Object.keys(mod).filter((k) => /^[A-Z]+$/.test(k)).sort();
}

export interface CallOptions {
  cookie?: string | null;
  body?: unknown;
  /** Raw body (string/bytes) instead of JSON. */
  raw?: BodyInit;
  headers?: Record<string, string>;
  /** Origin header; null omits it. Defaults to the app origin on non-GET requests. */
  origin?: string | null;
  /** Aborted when the client goes away (a held request can see that). */
  signal?: AbortSignal;
}

export interface Result<T = any> {
  status: number;
  headers: Headers;
  body: T;
  text: string;
}

/** Dispatches to the real route handler, like Next would. */
export async function call<T = any>(method: string, path: string, options: CallOptions = {}): Promise<Result<T>> {
  const url = new URL(path, ORIGIN);
  const match = routes.map((r) => ({ r, m: r.regex.exec(url.pathname) })).find((x) => x.m);
  if (!match?.m) throw new Error(`No route for ${url.pathname}`);
  const handler = (await match.r.load())[method];
  if (!handler) throw new Error(`No ${method} handler for ${url.pathname}`);
  const headers = new Headers(options.headers);
  if (options.cookie) headers.set('cookie', options.cookie);
  const origin = options.origin === undefined ? (method === 'GET' ? null : ORIGIN) : options.origin;
  if (origin) headers.set('origin', origin);
  let body: BodyInit | undefined;
  if (options.raw !== undefined) body = options.raw;
  else if (options.body !== undefined) {
    body = JSON.stringify(options.body);
    headers.set('content-type', 'application/json');
  }
  const req = new Request(url, { method, headers, body, ...(options.signal ? { signal: options.signal } : {}), ...(body ? { duplex: 'half' } : {}) } as RequestInit);
  const params = Object.fromEntries(match.r.names.map((n, i) => [n, decodeURIComponent(match.m![i + 1]!)]));
  const res = await handler(req, { params: Promise.resolve(params) });
  const text = await res.text();
  let parsed: unknown = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  return { status: res.status, headers: res.headers, body: parsed as T, text };
}

const TABLES = [
  'parity.managed_probes',
  'parity.managed_runs',
  'parity.managed_check_counters',
  'parity.managed_destinations',
  'parity.managed_executor_nonces',
  'parity.managed_executors',
  'parity.managed_settings',
  // x1991.usage_rates is deliberately not here: it carries the seeded rate.
  'x1991.usage_open_reservations',
  'x1991.usage_ledger',
  'x1991.usage_accounts',
  'parity.usage_counters',
  'parity.org_usage',
  'parity.audit_log',
  'parity.blob_purge_queue',
  'parity.blobs',
  'parity.notification_subscriptions',
  'parity.reviews',
  'parity.run_differences',
  'parity.scenarios',
  'parity.runs',
  'parity.project_tokens',
  'parity.projects',
  'parity.member_roles',
  'parity.org_settings',
  'parity.org_purges',
  'x1991.email_outbox',
  'x1991.webhook_events',
  'x1991.subscriptions',
  'x1991.billing_customers',
  'x1991.memberships',
  'x1991.users',
  'x1991.organizations',
];

let migrated = false;

/** Fresh state before each test: empty tables, default env, no test doubles. */
export async function resetDb(): Promise<void> {
  await flushBackground();
  for (const name of Object.keys(process.env)) if (!(name in BASE_ENV)) delete process.env[name];
  Object.assign(process.env, BASE_ENV);
  const db = await getDb();
  if (!migrated) {
    await applyMigrations(db); // no-op on PGlite (applied on open); needed for a real Postgres
    migrated = true;
  }
  await exec(`TRUNCATE ${TABLES.join(', ')} RESTART IDENTITY CASCADE`);
  resetRateLimits();
  clearLocalOutbox();
  setClerkBackendForTests(null);
  setStripeApiForTests(null);
  setBlobStoreForTests(null);
  setEmailProviderForTests(null);
  setAnalyticsForTests(null);
  setBindingsForTests(undefined);
  setInternalTokenForTests(null);
  setDnsResolverForTests(null);
  resetLocalDns();
}

export async function shutdown(): Promise<void> {
  await flushBackground();
  await closeDb();
}

let counter = 0;
export const unique = (prefix = 'x'): string => `${prefix}${Date.now().toString(36)}${(counter++).toString(36)}`;

export function cookieOf(res: Result): string {
  const header = res.headers.get('set-cookie') ?? '';
  return header.split(';')[0] ?? '';
}

export interface Actor {
  userId: string;
  email: string;
  orgId: string;
  orgSlug: string;
  cookie: string;
  /** For calling domain functions directly. Re-read with `authOf` after plan/role changes. */
  auth: AuthContext;
}

export interface ActorOptions {
  user?: string;
  /** null = signed in without an active organisation. */
  org?: string | null;
  role?: 'org:admin' | 'org:member';
}

/** Signs a fake user in through POST /api/dev/session (local identity provider). */
export async function actor(options: ActorOptions = {}): Promise<Actor> {
  const user = options.user ?? `user_${unique('u')}`;
  const org = options.org === undefined ? `org_${unique('o')}` : options.org;
  const role = options.role ?? 'org:admin';
  const res = await call('POST', '/api/dev/session', { body: { user, org, role } });
  if (res.status !== 200) throw new Error(`dev sign-in failed: ${JSON.stringify(res.body)}`);
  const cookie = cookieOf(res);
  return {
    userId: user,
    email: res.body.user.email,
    orgId: org ?? '',
    orgSlug: res.body.org?.slug ?? '',
    cookie,
    auth: await authOf(user, org, role, res.body.user.email),
  };
}

/** AuthContext for domain-level calls, built the same way a request builds it. */
export async function authOf(userId: string, orgId: string | null, role = 'org:admin', email?: string): Promise<AuthContext> {
  return authFromSession(
    sessionFromDevData({
      user: { id: userId, email: email ?? `${userId}@dev.example`, name: userId },
      org: orgId ? { id: orgId, slug: orgId.replace(/^org_/, '').replace(/_/g, '-').toLowerCase(), name: orgId } : null,
      role,
      iat: Date.now(),
    }),
    'local',
  );
}

/** Another person in the same organisation. */
export const colleague = (of: Actor, role: 'org:admin' | 'org:member' = 'org:member'): Promise<Actor> => actor({ org: of.orgId, role });

export async function setPlan(orgId: string, plan: 'free' | 'pro' | 'team', seats: number | null = null): Promise<void> {
  await setSubscription(orgId, { plan, status: plan === 'free' ? null : 'active', seats, provider: 'local' }, { source: 'seed' });
}

export async function setRoleOverride(orgId: string, userId: string, role: 'admin' | 'member' | 'viewer'): Promise<void> {
  await exec(
    `INSERT INTO parity.member_roles (org_id, user_id, role, updated_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role`,
    [orgId, userId, role, Date.now()],
  );
}

export async function createProject(who: Actor, name = 'shop-api', extra: Record<string, unknown> = {}): Promise<any> {
  const res = await call('POST', `/api/orgs/${who.orgId}/projects`, { cookie: who.cookie, body: { name, ...extra } });
  if (res.status !== 201) throw new Error(`createProject failed: ${JSON.stringify(res.body)}`);
  return res.body.project;
}

export async function createToken(who: Actor, projectId: string): Promise<{ id: string; secret: string }> {
  const res = await call('POST', `/api/orgs/${who.orgId}/projects/${projectId}/tokens`, { cookie: who.cookie, body: { name: 'ci' } });
  if (res.status !== 201) throw new Error(`createToken failed: ${JSON.stringify(res.body)}`);
  return { id: res.body.token.id, secret: res.body.secret };
}

export function ingest(secret: string | null, report: unknown, options: CallOptions = {}): Promise<Result> {
  return call('POST', '/api/v1/ingest', {
    origin: null,
    ...(typeof report === 'string' || report instanceof Uint8Array ? { raw: report as BodyInit } : { body: report }),
    ...options,
    headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...options.headers },
  });
}

/** An organisation on `plan` with an admin, one project and one token. */
export async function workspace(plan: 'free' | 'pro' | 'team' = 'team') {
  const admin = await actor();
  await setPlan(admin.orgId, plan);
  const project = await createProject(admin);
  const token = await createToken(admin, project.id);
  return { admin, project, token, org: admin.orgId };
}

export const auditActions = async (orgId: string): Promise<string[]> =>
  (await query<{ action: string }>('SELECT action FROM parity.audit_log WHERE org_id = $1 ORDER BY seq', [orgId])).map(
    (r) => r.action,
  );

/** Standard Webhooks (Svix) headers, as Clerk and Resend send them. `secret` is `whsec_<base64>`. */
export function svixHeaders(body: string, secret: string, id = unique('msg_'), timestampSeconds = Math.floor(Date.now() / 1000)): Record<string, string> {
  const key = Buffer.from(secret.replace(/^whsec_/, ''), 'base64');
  const signature = createHmac('sha256', key).update(`${id}.${timestampSeconds}.${body}`).digest('base64');
  return { 'svix-id': id, 'svix-timestamp': String(timestampSeconds), 'svix-signature': `v1,${signature}`, 'content-type': 'application/json' };
}
export const WEBHOOK_SECRET = `whsec_${Buffer.alloc(24, 9).toString('base64')}`;

// ---- report builders -------------------------------------------------------

export function difference(id: string, extra: Partial<Difference> = {}): Difference {
  return {
    id,
    kind: 'value_changed',
    location: 'body',
    path: '$.total',
    baseline: 10,
    candidate: 12,
    message: 'value changed from 10 to 12',
    ...extra,
  };
}

export function step(id: string, differences: Difference[] = [], extra: Partial<StepResult> = {}): StepResult {
  return {
    id,
    name: `GET /${id}`,
    phase: 'step',
    compared: true,
    outcome: differences.length ? 'changed' : 'unchanged',
    baseline: {
      request: { method: 'GET', url: 'https://baseline.example.test/orders/1', headers: { accept: 'application/json' } },
      response: { status: 200, headers: { 'content-type': 'application/json' }, body: { total: 10 }, body_bytes: 12, duration_ms: 4 },
    },
    candidate: {
      request: { method: 'GET', url: 'https://candidate.example.test/orders/1', headers: { accept: 'application/json' } },
      response: { status: 200, headers: { 'content-type': 'application/json' }, body: { total: 12 }, body_bytes: 12, duration_ms: 5 },
    },
    differences,
    ...extra,
  };
}

export function scenario(id: string, steps: StepResult[], extra: Partial<ScenarioResult> = {}): ScenarioResult {
  const changed = steps.some((s) => s.differences.length > 0);
  return {
    id,
    name: `Scenario ${id}`,
    source: { kind: 'openapi', operation: 'GET /orders/{id}' },
    tags: ['orders'],
    outcome: changed ? 'changed' : 'unchanged',
    duration_ms: 12,
    mutating: false,
    steps,
    ...extra,
  };
}

export interface ReportOptions {
  runId?: string;
  baselineRevision?: string | null;
  candidateRevision?: string | null;
  fingerprint?: string;
  scenarios?: ScenarioResult[];
  pullRequest?: number;
  verdict?: 'pass' | 'fail';
  startedAt?: string;
}

export function makeReport(options: ReportOptions = {}): Report {
  const scenarios = options.scenarios ?? [
    scenario('get-order', [step('get', [difference('d1'), difference('d2', { path: '$.currency' })])]),
    scenario('list-orders', [step('list')]),
  ];
  const differences = scenarios.reduce((n, s) => n + s.steps.reduce((m, st) => m + st.differences.length, 0), 0);
  const changed = scenarios.filter((s) => s.outcome === 'changed').length;
  const started = options.startedAt ?? '2026-11-20T10:00:00.000Z';
  const env = (name: 'baseline' | 'candidate', revision: string | null | undefined) => ({
    name,
    url: `https://${name}.example.test`,
    ...(revision ? { revision } : {}),
  });
  return {
    schema: 'parity.report/v1',
    run: {
      id: options.runId ?? `run_${unique('')}${'0'.repeat(12)}`.slice(0, 28),
      started_at: started,
      finished_at: new Date(Date.parse(started) + 4200).toISOString(),
      duration_ms: 4200,
      seed: 42,
      nonce: 'n-1',
      tool: { name: 'parity', version: '0.1.0' },
      config_fingerprint: options.fingerprint ?? 'cfg-aaaa',
      cancelled: false,
      dry_run: false,
      baseline: env('baseline', options.baselineRevision === undefined ? 'base-1' : options.baselineRevision),
      candidate: env('candidate', options.candidateRevision === undefined ? 'cand-1' : options.candidateRevision),
      git: { repository: 'x1991labs/parity', ref: 'refs/pull/7/merge', pull_request: options.pullRequest ?? 7 },
    },
    summary: {
      total: scenarios.length,
      unchanged: scenarios.length - changed,
      changed,
      errors: 0,
      inconclusive: 0,
      skipped: 0,
      differences,
      requests: scenarios.length * 2,
    },
    policy: {
      unexpected_changes: 'fail',
      environment_errors: 'fail',
      inconclusive: 'warn',
      verdict: options.verdict ?? (changed ? 'fail' : 'pass'),
      exit_code: changed ? 1 : 0,
      violations: changed ? [`${changed} scenario(s) changed`] : [],
    },
    comparison: {
      status: 'exact',
      body: 'semantic',
      headers: ['content-type'],
      ignore: ['$.request_id'],
      arrays: 'ordered',
      null_vs_missing: 'distinct',
      numeric_tolerance: 0,
    },
    scenarios,
  };
}

/** A passing report (no differences). */
export const passingReport = (options: ReportOptions = {}): Report =>
  makeReport({ scenarios: [scenario('list-orders', [step('list')])], ...options });
