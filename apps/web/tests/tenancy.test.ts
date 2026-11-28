/**
 * Tenant isolation: every resource type, addressed by id, from another
 * organisation — and from the right person with the wrong ACTIVE organisation.
 * Cross-tenant access is always 404, never 403, and never leaks existence.
 */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { getProject, listProjects } from '../src/server/projects.ts';
import { getRun } from '../src/server/runs.ts';
import { query } from '../src/server/db.ts';
import { getRunCost, reserveUsage, settleUsage } from '../src/server/usage-ledger.ts';
import {
  ROUTE_PATTERNS,
  actor,
  call,
  colleague,
  ingest,
  makeReport,
  resetDb,
  routeMethods,
  shutdown,
  workspace,
  type Actor,
} from './helpers.ts';
import { enableManaged, newKeys, verified } from './managed-helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

async function fixture() {
  const a = await workspace('team');
  const run = (await ingest(a.token.secret, makeReport())).body.run.id as string;
  const detail = await call('GET', `/api/orgs/${a.org}/runs/${run}`, { cookie: a.admin.cookie });
  const scenarioRow = detail.body.scenarios[0].id as string;
  const member = await colleague(a.admin);
  const b = await workspace('team');
  // A managed run with a cost, in A.
  process.env.PARITY_MANAGED_EXECUTION = '1';
  const managedRun = 'mrun_tenancy';
  const reserved = await reserveUsage({ orgId: a.org, product: 'parity', meter: 'runner_second', subjectId: managedRun, maxUnits: 60 });
  if (!reserved.ok) throw new Error(reserved.message);
  await settleUsage({ orgId: a.org, product: 'parity', reservationId: reserved.reservation.id, startedAt: 1_000, endedAt: 31_000, outcome: 'completed' });
  // A verified destination and a queued managed run, in A (the gate has to be open for these routes to exist at all).
  enableManaged(newKeys());
  const destination = (await verified(a.admin, 'https://api.tenancy-a.org')).id as string;
  const admitted = await call('POST', `/api/orgs/${a.org}/managed/runs`, { cookie: a.admin.cookie, body: { project: a.project.id, baseline: 'https://api.tenancy-a.org', candidate: 'https://api.tenancy-a.org', plan: { config: 'version: 1\n' }, max_duration_s: 5 } });
  if (admitted.status !== 201) throw new Error(`managed run not admitted: ${JSON.stringify(admitted.body)}`);
  return { a, b, run, scenarioRow, member, managedRun, destination, queuedRun: admitted.body.run.id as string };
}

/** Every (method, path) that names a resource of organisation A. */
function requestsAgainst(org: string, f: Awaited<ReturnType<typeof fixture>>): [string, string, unknown?][] {
  const p = `/api/orgs/${org}/projects/${f.a.project.id}`;
  const r = `/api/orgs/${org}/runs/${f.run}`;
  const review = { scenario_id: 'get-order', difference_id: 'd1', classification: 'intentional' };
  return [
    ['GET', `/api/orgs/${org}`],
    ['PATCH', `/api/orgs/${org}`, { default_policy: null }],
    ['GET', `/api/orgs/${org}/members`],
    ['PUT', `/api/orgs/${org}/members/${f.member.userId}/role`, { role: 'viewer' }],
    ['DELETE', `/api/orgs/${org}/members/${f.member.userId}/role`],
    ['GET', `/api/orgs/${org}/audit`],
    ['GET', `/api/orgs/${org}/billing`],
    ['POST', `/api/orgs/${org}/billing/checkout`, { plan: 'pro' }],
    ['POST', `/api/orgs/${org}/billing/portal`, {}],
    ['POST', `/api/orgs/${org}/billing/dev-plan`, { plan: 'team' }],
    ['GET', `/api/orgs/${org}/projects`],
    ['POST', `/api/orgs/${org}/projects`, { name: 'intruder' }],
    ['GET', `/api/orgs/${org}/usage`],
    ['GET', `/api/orgs/${org}/managed-usage`],
    ['PUT', `/api/orgs/${org}/managed-usage/limit`, { limit_micro_usd: 1_000_000 }],
    ['GET', `/api/orgs/${org}/managed-usage/runs/${f.managedRun}`],
    ['GET', `/api/orgs/${org}/managed-usage/statements/2026-11`],
    ['GET', `/api/orgs/${org}/managed/destinations`],
    ['POST', `/api/orgs/${org}/managed/destinations`, { url: 'https://api.intruder.org' }],
    ['POST', `/api/orgs/${org}/managed/destinations/${f.destination}/check`],
    ['DELETE', `/api/orgs/${org}/managed/destinations/${f.destination}`],
    ['GET', `/api/orgs/${org}/managed/runs`],
    ['POST', `/api/orgs/${org}/managed/runs`, { project: f.a.project.id, baseline: 'https://api.tenancy-a.org', candidate: 'https://api.tenancy-a.org', plan: { config: 'version: 1\n' } }],
    ['GET', `/api/orgs/${org}/managed/runs/${f.queuedRun}`],
    ['POST', `/api/orgs/${org}/managed/runs/${f.queuedRun}/cancel`],
    ['GET', p],
    ['PATCH', p, { name: 'renamed' }],
    ['DELETE', p],
    ['GET', `${p}/tokens`],
    ['POST', `${p}/tokens`, { name: 'x' }],
    ['DELETE', `${p}/tokens/${f.a.token.id}`],
    ['GET', `${p}/runs`],
    ['GET', `${p}/audit`],
    ['GET', `${p}/notifications`],
    ['PUT', `${p}/notifications`],
    ['DELETE', `${p}/notifications`],
    ['GET', r],
    ['DELETE', r],
    ['GET', `${r}/scenarios/${f.scenarioRow}`],
    ['GET', `${r}/reviews`],
    ['PUT', `${r}/reviews`, review],
    ['PUT', `${r}/reviews/bulk`, { items: [review] }],
  ];
}

describe('tenant isolation', () => {
  test('the fixture covers every organisation-scoped route and method', async () => {
    const f = await fixture();
    const covered = new Set(
      requestsAgainst('X', f).map(([m, path]) => {
        const pattern = ROUTE_PATTERNS.find((pat) => new RegExp(`^${pat.replace(/\[[a-z]+\]/g, '[^/]+')}$`).test(path));
        return `${m} ${pattern}`;
      }),
    );
    for (const pattern of ROUTE_PATTERNS.filter((p) => p.startsWith('/api/orgs/'))) {
      for (const method of await routeMethods(pattern)) expect(covered, `${method} ${pattern}`).toContain(`${method} ${pattern}`);
    }
  });

  test("another organisation's admin gets 404 for everything in A, addressed through A", async () => {
    const f = await fixture();
    for (const [method, path, body] of requestsAgainst(f.a.org, f)) {
      const res = await call(method, path, { cookie: f.b.admin.cookie, body });
      expect(res.status, `${method} ${path}`).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    }
    for (const [method, path, body] of requestsAgainst(f.a.admin.orgSlug, f)) {
      expect((await call(method, path, { cookie: f.b.admin.cookie, body })).status, `${method} ${path} (slug)`).toBe(404);
    }
  });

  test("A's resource ids do not resolve under B's own organisation path", async () => {
    const f = await fixture();
    const own = new Set(['', '/members', '/audit', '/billing', '/billing/checkout', '/billing/portal', '/billing/dev-plan', '/projects', '/usage', '/managed-usage', '/managed-usage/limit', '/managed-usage/statements/2026-11', '/managed/destinations', '/managed/runs']);
    for (const [method, path, body] of requestsAgainst(f.b.org, f)) {
      const rest = path.slice(`/api/orgs/${f.b.org}`.length);
      if (own.has(rest)) continue; // B's own collection endpoints: legitimately theirs
      const res = await call(method, path, { cookie: f.b.admin.cookie, body });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    // And nothing of A changed or leaked.
    const list = await call('GET', `/api/orgs/${f.b.org}/projects`, { cookie: f.b.admin.cookie });
    expect(list.body.projects.map((p: any) => p.id)).toEqual([f.b.project.id]);
    const still = await call('GET', `/api/orgs/${f.a.org}/projects/${f.a.project.id}`, { cookie: f.a.admin.cookie });
    expect(still.body.project.name).toBe('shop-api');
    expect((await call('GET', `/api/orgs/${f.a.org}/runs/${f.run}`, { cookie: f.a.admin.cookie })).status).toBe(200);
    // A's verification was neither checked nor revoked, and A's managed run was neither read nor cancelled.
    expect(await query('SELECT status FROM parity.managed_destinations WHERE id = $1', [f.destination])).toEqual([{ status: 'verified' }]);
    expect(await query('SELECT status FROM parity.managed_runs WHERE id = $1', [f.queuedRun])).toEqual([{ status: 'queued' }]);
    expect((await query('SELECT org_id FROM parity.managed_runs')).every((r: any) => r.org_id === f.a.org)).toBe(true);
  });

  test('a member of A whose ACTIVE organisation is another one gets 404 for A', async () => {
    const f = await fixture();
    // Same person, signed in with a different active organisation.
    const elsewhere = await actor({ user: f.a.admin.userId, org: f.b.org, role: 'org:member' });
    for (const [method, path, body] of requestsAgainst(f.a.org, f)) {
      expect((await call(method, path, { cookie: elsewhere.cookie, body })).status, `${method} ${path}`).toBe(404);
    }
  });

  test('no active organisation → 409 organization_required; signed out → 401', async () => {
    const f = await fixture();
    const none = await actor({ user: f.a.admin.userId, org: null });
    for (const [method, path, body] of requestsAgainst(f.a.org, f)) {
      const res = await call(method, path, { cookie: none.cookie, body });
      expect(res.status, `${method} ${path}`).toBe(409);
      expect(res.body.error.code).toBe('organization_required');
      expect((await call(method, path, { body })).status).toBe(401);
    }
  });

  test('domain functions enforce the same boundary without HTTP', async () => {
    const f = await fixture();
    const intruder: Actor = f.b.admin;
    await expect(getProject(intruder.auth, f.a.org, f.a.project.id)).rejects.toMatchObject({ status: 404 });
    await expect(getProject(intruder.auth, f.b.org, f.a.project.id)).rejects.toMatchObject({ status: 404 });
    await expect(getRun(intruder.auth, f.b.org, f.run)).rejects.toMatchObject({ status: 404 });
    await expect(listProjects(intruder.auth, f.a.org)).rejects.toMatchObject({ status: 404 });
    await expect(getRunCost(intruder.auth, f.a.org, f.managedRun)).rejects.toMatchObject({ status: 404 });
    await expect(getRunCost(intruder.auth, f.b.org, f.managedRun)).rejects.toMatchObject({ status: 404 });
    expect((await getRunCost(f.a.admin.auth, f.a.org, f.managedRun)).billed_units).toBe(30);
    expect((await listProjects(f.a.admin.auth, f.a.org)).projects).toHaveLength(1);
  });

  test('a project slug resolves only inside its own organisation', async () => {
    const f = await fixture();
    // Both organisations have a project with the slug `shop-api`.
    const a = await call('GET', `/api/orgs/${f.a.org}/projects/shop-api`, { cookie: f.a.admin.cookie });
    const b = await call('GET', `/api/orgs/${f.b.org}/projects/shop-api`, { cookie: f.b.admin.cookie });
    expect(a.body.project.id).toBe(f.a.project.id);
    expect(b.body.project.id).toBe(f.b.project.id);
    expect(a.body.project.id).not.toBe(b.body.project.id);
  });

  test('responses are never cacheable and errors are uniform', async () => {
    const f = await fixture();
    const ok = await call('GET', `/api/orgs/${f.a.org}/projects`, { cookie: f.a.admin.cookie });
    expect(ok.headers.get('cache-control')).toBe('no-store');
    const missing = await call('GET', `/api/orgs/${f.a.org}/projects/prj_nope`, { cookie: f.a.admin.cookie });
    expect(missing.headers.get('cache-control')).toBe('no-store');
    expect(Object.keys(missing.body)).toEqual(['error']);
    expect(missing.body.error).toEqual({ code: 'not_found', message: 'Not found' });
  });

  test('every table in both schemas has row level security enabled and no policies', async () => {
    const tables = await query<{ schemaname: string; tablename: string; rowsecurity: boolean }>(
      "SELECT schemaname, tablename, rowsecurity FROM pg_tables WHERE schemaname IN ('parity', 'x1991')",
    );
    expect(tables.length).toBeGreaterThan(18);
    for (const t of tables) expect(t.rowsecurity, `${t.schemaname}.${t.tablename}`).toBe(true);
    expect(await query("SELECT 1 FROM pg_policies WHERE schemaname IN ('parity', 'x1991')")).toHaveLength(0);
    expect(await query("SELECT 1 FROM pg_tables WHERE schemaname = 'public'")).toHaveLength(0);
  });
});
