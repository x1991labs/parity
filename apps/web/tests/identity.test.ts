/** Identity adapters, the x1991 mirror, Parity roles, CSRF and the Clerk webhook. */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { authenticate } from '../src/server/access.ts';
import { setClerkBackendForTests, type ClerkBackend } from '../src/server/adapters/identity/index.ts';
import { signDevSession, verifyDevSession, DEV_COOKIE } from '../src/server/adapters/identity/local.ts';
import { query } from '../src/server/db.ts';
import { config } from '../src/server/env.ts';
import {
  WEBHOOK_SECRET,
  actor,
  auditActions,
  call,
  colleague,
  createProject,
  ingest,
  makeReport,
  resetDb,
  setPlan,
  setRoleOverride,
  shutdown,
  svixHeaders,
  workspace,
} from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

const count = async (table: string): Promise<number> => (await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`))[0]!.n;

describe('local identity (development substitute)', () => {
  test('POST /api/dev/session sets a signed HttpOnly cookie; /me reflects it; DELETE clears it', async () => {
    const res = await call('POST', '/api/dev/session', { body: { user: 'user_alice', org: 'org_acme_test', role: 'org:admin' } });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get('set-cookie')!;
    expect(setCookie).toMatch(new RegExp(`^${DEV_COOKIE}=`));
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    const cookie = setCookie.split(';')[0]!;
    const me = await call('GET', '/api/auth/me', { cookie });
    expect(me.body).toMatchObject({
      user: { id: 'user_alice' },
      auth_mode: 'local',
      org: { id: 'org_acme_test', slug: 'acme-test', role: 'admin', plan: 'free' },
      features: { billing: { provider: 'local', configured: true }, analytics: null, dev_identities: true },
    });
    expect(me.body.org.entitlements.capabilities.review).toBe(false);
    const out = await call('DELETE', '/api/dev/session', { cookie });
    expect(out.headers.get('set-cookie')).toContain('Max-Age=0');
  });

  test('signed out: /me is 200 with user null; protected routes are 401', async () => {
    const me = await call('GET', '/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body).toMatchObject({ user: null, org: null, auth_mode: 'local' });
    expect((await call('GET', '/api/orgs/org_x/projects')).status).toBe(401);
  });

  test('a tampered or foreign-signed cookie is not a session', async () => {
    const a = await actor();
    const [name, value] = a.cookie.split('=') as [string, string];
    const [body, sig] = value.split('.') as [string, string];
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, 'base64url').toString()), role: 'org:admin', org: { id: 'org_victim', slug: 'v', name: 'v' } })).toString('base64url');
    expect((await call('GET', '/api/auth/me', { cookie: `${name}=${forged}.${sig}` })).body.user).toBeNull();
    expect((await call('GET', '/api/auth/me', { cookie: `${name}=${body}.${'0'.repeat(64)}` })).body.user).toBeNull();
    expect((await call('GET', '/api/auth/me', { cookie: `${name}=garbage` })).body.user).toBeNull();
    // Expired sessions are rejected too.
    const old = signDevSession({ user: { id: 'user_x', email: 'x@dev.example', name: 'x' }, org: null, role: 'org:member', iat: Date.now() - 40 * 24 * 3600 * 1000 });
    expect(verifyDevSession(old)).toBeNull();
    // A different signing secret invalidates existing cookies.
    process.env.PARITY_DEV_SESSION_SECRET = 'another-secret';
    expect((await call('GET', '/api/auth/me', { cookie: a.cookie })).body.user).toBeNull();
  });

  test('seeded identity keys resolve; GET /api/dev/identities lists them', async () => {
    const res = await call('POST', '/api/dev/session', { body: { user: 'viewer' } });
    expect(res.body).toMatchObject({ user: { id: 'user_dev_viewer', email: 'vera.viewer@acme.example' }, org: { id: 'org_dev_acme', slug: 'acme' } });
    const list = await call('GET', '/api/dev/identities');
    expect(list.body.identities.map((i: any) => i.key)).toEqual(['admin', 'member', 'viewer', 'outsider']);
    expect(list.body.identities.find((i: any) => i.key === 'admin').seeded).toBe(true);
    expect(list.body.identities.find((i: any) => i.key === 'outsider').seeded).toBe(false);
  });

  test('input is validated', async () => {
    expect((await call('POST', '/api/dev/session', { body: { user: 'not an id' } })).status).toBe(400);
    expect((await call('POST', '/api/dev/session', { body: { user: 'user_a', org: 'acme' } })).status).toBe(400);
    expect((await call('POST', '/api/dev/session', { body: { user: 'user_a', role: 'owner' } })).status).toBe(400);
  });

  test('the dev endpoints are 404 in Clerk mode, and a dev cookie means nothing there', async () => {
    const a = await actor();
    process.env.PARITY_AUTH = 'clerk';
    setClerkBackendForTests({ auth: async () => ({ userId: null }), getUser: async () => ({ email: '', name: '' }), getOrganization: async () => ({ name: '', slug: null }) });
    expect((await call('POST', '/api/dev/session', { body: { user: 'admin' } })).status).toBe(404);
    expect((await call('DELETE', '/api/dev/session', { cookie: a.cookie })).status).toBe(404);
    expect((await call('GET', '/api/dev/identities')).status).toBe(404);
    expect((await call('GET', '/api/auth/me', { cookie: a.cookie })).body).toMatchObject({ user: null, auth_mode: 'clerk', features: { dev_identities: false } });
    expect((await call('GET', `/api/orgs/${a.orgId}/projects`, { cookie: a.cookie })).status).toBe(401);
  });

  test('local identity is refused in production, whatever the configuration says', () => {
    const env = process.env as Record<string, string | undefined>;
    env.NODE_ENV = 'production';
    try {
      expect(() => config.authMode).toThrow(/refused in production/);
      delete env.PARITY_AUTH;
      expect(() => config.authMode).toThrow(/refused in production/);
      env.CLERK_SECRET_KEY = 'sk_test_x';
      expect(config.authMode).toBe('clerk');
      env.PARITY_AUTH = 'local';
      expect(() => config.authMode).toThrow(/refused in production/);
    } finally {
      env.NODE_ENV = 'test';
    }
  });
});

describe('Clerk identity (with a fake backend)', () => {
  function fakeClerk(session: Awaited<ReturnType<ClerkBackend['auth']>>) {
    const calls = { getUser: 0, getOrganization: 0 };
    const state = { session, failLookups: false };
    const backend: ClerkBackend = {
      auth: async () => state.session,
      getUser: async (id) => {
        calls.getUser++;
        if (state.failLookups) throw new Error('clerk down');
        return { email: `${id}@clerk.example`, name: 'Clara Clerk' };
      },
      getOrganization: async (id) => {
        calls.getOrganization++;
        if (state.failLookups) throw new Error('clerk down');
        return { name: `Org ${id}`, slug: 'clerk-org' };
      },
    };
    process.env.PARITY_AUTH = 'clerk';
    setClerkBackendForTests(backend);
    return { calls, state };
  }

  test('auth() → AuthContext; user and organisation are mirrored lazily, exactly once', async () => {
    const { calls } = fakeClerk({ userId: 'user_c1', orgId: 'org_c1', orgSlug: 'clerk-org', orgRole: 'org:admin' });
    const me = await call('GET', '/api/auth/me');
    expect(me.body).toMatchObject({
      auth_mode: 'clerk',
      user: { id: 'user_c1', email: 'user_c1@clerk.example', name: 'Clara Clerk' },
      org: { id: 'org_c1', slug: 'clerk-org', name: 'Org org_c1', role: 'admin', plan: 'free' },
    });
    for (let i = 0; i < 3; i++) await call('GET', '/api/auth/me');
    expect(calls).toEqual({ getUser: 1, getOrganization: 1 });
    expect(await count('x1991.users')).toBe(1);
    expect(await count('x1991.organizations')).toBe(1);
    expect(await query('SELECT org_id, user_id, role FROM x1991.memberships')).toEqual([{ org_id: 'org_c1', user_id: 'user_c1', role: 'org:admin' }]);
    // A full request cycle works through the Clerk adapter.
    const created = await call('POST', '/api/orgs/clerk-org/projects', { body: { name: 'api' } });
    expect(created.status).toBe(201);
  });

  test('concurrent first requests are race-safe (one row each, no errors)', async () => {
    fakeClerk({ userId: 'user_c2', orgId: 'org_c2', orgSlug: 'racy', orgRole: 'org:member' });
    const results = await Promise.all(Array.from({ length: 8 }, () => call('GET', '/api/auth/me')));
    expect(results.map((r) => r.status)).toEqual(Array(8).fill(200));
    expect(new Set(results.map((r) => r.body.org.id))).toEqual(new Set(['org_c2']));
    expect(await count('x1991.users')).toBe(1);
    expect(await count('x1991.organizations')).toBe(1);
    expect(await count('x1991.memberships')).toBe(1);
  });

  test('role and slug changes in Clerk are picked up from the session', async () => {
    const { state } = fakeClerk({ userId: 'user_c3', orgId: 'org_c3', orgSlug: 'before', orgRole: 'org:member' });
    expect((await call('GET', '/api/auth/me')).body.org).toMatchObject({ slug: 'before', role: 'member' });
    state.session = { userId: 'user_c3', orgId: 'org_c3', orgSlug: 'after', orgRole: 'org:admin' };
    expect((await call('GET', '/api/auth/me')).body.org).toMatchObject({ slug: 'after', role: 'admin' });
    expect((await call('GET', '/api/orgs/after/projects')).status).toBe(200);
    expect((await call('GET', '/api/orgs/before/projects')).status).toBe(404);
  });

  test('no session → null; no active organisation → org null and 409 on org routes', async () => {
    const { state } = fakeClerk({ userId: null });
    expect(await authenticate(new Request('http://localhost/'))).toBeNull();
    state.session = { userId: 'user_c4', orgId: null };
    const me = await call('GET', '/api/auth/me');
    expect(me.body).toMatchObject({ user: { id: 'user_c4' }, org: null });
    const res = await call('GET', '/api/orgs/org_any/projects');
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('organization_required');
    expect(await count('x1991.organizations')).toBe(0);
  });

  test('a Clerk outage while mirroring does not take the API down', async () => {
    const { state } = fakeClerk({ userId: 'user_c5', orgId: 'org_c5', orgSlug: 'outage', orgRole: 'org:admin' });
    state.failLookups = true;
    const me = await call('GET', '/api/auth/me');
    expect(me.status).toBe(200);
    expect(me.body.org).toMatchObject({ id: 'org_c5', slug: 'outage', name: 'outage' });
  });

  test('an organisation deleted in Clerk cannot be revived by a stale session', async () => {
    fakeClerk({ userId: 'user_c6', orgId: 'org_c6', orgSlug: 'gone', orgRole: 'org:admin' });
    await call('GET', '/api/auth/me');
    await query('UPDATE x1991.organizations SET deleted_at = 1 WHERE id = $1', ['org_c6']);
    expect((await call('GET', '/api/auth/me')).body.org).toBeNull();
    expect((await call('GET', '/api/orgs/gone/projects')).status).toBe(409);
  });
});

describe('Parity roles (product-specific permissions)', () => {
  test('default mapping: org:admin → admin, anything else → member', async () => {
    const admin = await actor();
    const member = await colleague(admin);
    expect((await call('GET', '/api/auth/me', { cookie: admin.cookie })).body.org.role).toBe('admin');
    expect((await call('GET', '/api/auth/me', { cookie: member.cookie })).body.org.role).toBe('member');
    expect(admin.auth.role).toBe('admin');
    expect(member.auth.role).toBe('member');
  });

  test('members read; only admins manage projects, tokens, runs, billing and audit', async () => {
    const { admin, project, token } = await workspace('team');
    const member = await colleague(admin);
    const run = (await ingest(token.secret, makeReport())).body.run.id;
    const base = `/api/orgs/${admin.orgId}`;
    for (const path of [`${base}/projects`, `${base}/projects/${project.id}`, `${base}/projects/${project.id}/runs`, `${base}/runs/${run}`, `${base}/members`, base]) {
      expect((await call('GET', path, { cookie: member.cookie })).status, path).toBe(200);
    }
    const denied: [string, string, unknown?][] = [
      ['POST', `${base}/projects`, { name: 'x' }],
      ['PATCH', `${base}/projects/${project.id}`, { name: 'x' }],
      ['DELETE', `${base}/projects/${project.id}`],
      ['GET', `${base}/projects/${project.id}/tokens`],
      ['POST', `${base}/projects/${project.id}/tokens`, { name: 'x' }],
      ['DELETE', `${base}/projects/${project.id}/tokens/${token.id}`],
      ['DELETE', `${base}/runs/${run}`],
      ['GET', `${base}/audit`],
      ['GET', `${base}/billing`],
      ['POST', `${base}/billing/dev-plan`, { plan: 'free' }],
      ['PATCH', base, { default_policy: null }],
      ['PUT', `${base}/members/${admin.userId}/role`, { role: 'viewer' }],
    ];
    for (const [method, path, body] of denied) {
      const res = await call(method, path, { cookie: member.cookie, body });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.body.error.code).toBe('forbidden');
    }
  });

  test('an admin overrides a person to viewer without touching Clerk; viewers are read-only', async () => {
    const { admin, project, token } = await workspace('team');
    const person = await colleague(admin, 'org:admin'); // an admin in Clerk…
    const run = (await ingest(token.secret, makeReport())).body.run.id;
    const base = `/api/orgs/${admin.orgId}`;

    const set = await call('PUT', `${base}/members/${person.userId}/role`, { cookie: admin.cookie, body: { role: 'viewer' } });
    expect(set.status).toBe(200);
    expect(set.body.member).toMatchObject({ user_id: person.userId, provider_role: 'org:admin', default_role: 'admin', role: 'viewer', overridden: true });
    // …but a viewer in Parity. The Clerk mirror is untouched.
    expect((await call('GET', '/api/auth/me', { cookie: person.cookie })).body.org).toMatchObject({ role: 'viewer', can_review: false });
    expect(await query('SELECT role FROM x1991.memberships WHERE user_id = $1', [person.userId])).toEqual([{ role: 'org:admin' }]);

    expect((await call('GET', `${base}/runs/${run}`, { cookie: person.cookie })).body.can_review).toBe(false);
    const writes: [string, string, unknown?][] = [
      ['POST', `${base}/projects`, { name: 'x' }],
      ['PATCH', `${base}/projects/${project.id}`, { name: 'x' }],
      ['DELETE', `${base}/runs/${run}`],
      ['PUT', `${base}/runs/${run}/reviews`, { scenario_id: 'get-order', difference_id: 'd1', classification: 'intentional' }],
      ['PUT', `${base}/runs/${run}/reviews/bulk`, { items: [{ scenario_id: 'get-order', difference_id: 'd1', classification: 'regression' }] }],
      ['POST', `${base}/projects/${project.id}/tokens`, { name: 'x' }],
    ];
    for (const [method, path, body] of writes) expect((await call(method, path, { cookie: person.cookie, body })).status, `${method} ${path}`).toBe(403);

    const list = await call('GET', `${base}/members`, { cookie: admin.cookie });
    expect(list.body.members).toHaveLength(2);
    expect(list.body.seats_used).toBe(2);
    expect(list.body.members.find((m: any) => m.user_id === person.userId)).toMatchObject({ role: 'viewer', overridden: true });

    const reset = await call('DELETE', `${base}/members/${person.userId}/role`, { cookie: admin.cookie });
    expect(reset.body.member).toMatchObject({ role: 'admin', overridden: false });
    expect((await call('GET', '/api/auth/me', { cookie: person.cookie })).body.org.role).toBe('admin');
    expect((await auditActions(admin.orgId)).filter((a) => a.startsWith('member.'))).toEqual(['member.role_set', 'member.role_reset']);
  });

  test('overrides need the Team plan, an admin, a known member — and never apply to yourself', async () => {
    const { admin } = await workspace('pro');
    const person = await colleague(admin);
    const path = `/api/orgs/${admin.orgId}/members/${person.userId}/role`;
    const gated = await call('PUT', path, { cookie: admin.cookie, body: { role: 'viewer' } });
    expect(gated.status).toBe(402);
    expect(gated.body.error).toMatchObject({ code: 'plan_required', required_plan: 'team', capability: 'team_members' });
    await setPlan(admin.orgId, 'team');
    expect((await call('PUT', path, { cookie: admin.cookie, body: { role: 'owner' } })).status).toBe(400);
    expect((await call('PUT', `/api/orgs/${admin.orgId}/members/user_unknown/role`, { cookie: admin.cookie, body: { role: 'viewer' } })).status).toBe(404);
    const self = await call('PUT', `/api/orgs/${admin.orgId}/members/${admin.userId}/role`, { cookie: admin.cookie, body: { role: 'viewer' } });
    expect(self.status).toBe(409);
    expect(self.body.error.code).toBe('cannot_change_own_role');
    // Someone from another organisation cannot be given a role here.
    const outsider = await actor();
    expect((await call('PUT', `/api/orgs/${admin.orgId}/members/${outsider.userId}/role`, { cookie: admin.cookie, body: { role: 'admin' } })).status).toBe(404);
  });

  test('there is no endpoint to add, invite or remove members', async () => {
    const admin = await actor();
    const { routeMethods, ROUTE_PATTERNS } = await import('./helpers.ts');
    expect(await routeMethods('/api/orgs/[org]/members')).toEqual(['GET']);
    expect(ROUTE_PATTERNS.filter((p) => /invite|signup|login|password/.test(p))).toEqual([]);
    expect(admin.auth.role).toBe('admin');
  });

  test('an override can also promote: a Clerk member made Parity admin', async () => {
    const { admin } = await workspace('team');
    const person = await colleague(admin);
    await setRoleOverride(admin.orgId, person.userId, 'admin');
    expect((await call('POST', `/api/orgs/${admin.orgId}/projects`, { cookie: person.cookie, body: { name: 'second' } })).status).toBe(201);
  });
});

describe('CSRF', () => {
  test('cookie-authenticated writes need a same-origin Origin or Sec-Fetch-Site', async () => {
    const admin = await actor();
    await setPlan(admin.orgId, 'pro');
    const path = `/api/orgs/${admin.orgId}/projects`;
    const body = { name: 'p' };
    const cross = await call('POST', path, { cookie: admin.cookie, body, origin: 'https://evil.example' });
    expect(cross.status).toBe(403);
    expect(cross.body.error.code).toBe('csrf_failed');
    expect((await call('POST', path, { cookie: admin.cookie, body, origin: null })).status).toBe(403);
    expect((await call('POST', path, { cookie: admin.cookie, body, origin: null, headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403);
    expect((await call('POST', path, { cookie: admin.cookie, body, origin: 'null' })).status).toBe(403);
    expect((await call('POST', path, { cookie: admin.cookie, body, origin: null, headers: { 'sec-fetch-site': 'same-origin' } })).status).toBe(201);
    expect((await call('POST', path, { cookie: admin.cookie, body: { name: 'q' } })).status).toBe(201);
    // Reads are not affected.
    expect((await call('GET', path, { cookie: admin.cookie, origin: 'https://evil.example' })).status).toBe(200);
    // The dev sign-in itself is protected too (login CSRF).
    expect((await call('POST', '/api/dev/session', { body: { user: 'admin' }, origin: 'https://evil.example' })).status).toBe(403);
  });

  test('PARITY_APP_URL pins the accepted origin', async () => {
    const admin = await actor();
    process.env.PARITY_APP_URL = 'https://parity.example.com';
    const path = `/api/orgs/${admin.orgId}/projects`;
    expect((await call('POST', path, { cookie: admin.cookie, body: { name: 'a' } })).status).toBe(403);
    expect((await call('POST', path, { cookie: admin.cookie, body: { name: 'a' }, origin: 'https://parity.example.com' })).status).toBe(201);
  });

  test('ingest ignores cookies entirely: a session is not a credential there', async () => {
    const { admin } = await workspace('team');
    const res = await ingest(null, makeReport(), { cookie: admin.cookie, origin: 'http://localhost:3000' });
    expect(res.status).toBe(401);
  });
});

describe('Clerk webhook', () => {
  const send = (event: unknown, options: { id?: string; secret?: string; mutate?: (body: string) => string } = {}) => {
    const body = JSON.stringify(event);
    const headers = svixHeaders(body, options.secret ?? WEBHOOK_SECRET, options.id);
    return call('POST', '/api/clerk/webhook', { raw: options.mutate ? options.mutate(body) : body, headers, origin: null });
  };
  beforeEach(() => {
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = WEBHOOK_SECRET;
  });

  test('503 when the signing secret is not configured; 400 on a bad signature or a tampered body', async () => {
    delete process.env.CLERK_WEBHOOK_SIGNING_SECRET;
    expect((await send({ type: 'user.created', data: { id: 'user_w' } })).status).toBe(503);
    process.env.CLERK_WEBHOOK_SIGNING_SECRET = WEBHOOK_SECRET;
    const wrong = await send({ type: 'user.created', data: { id: 'user_w' } }, { secret: `whsec_${Buffer.alloc(24, 1).toString('base64')}` });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('invalid_signature');
    expect((await send({ type: 'user.created', data: { id: 'user_w' } }, { mutate: (b) => b.replace('user_w', 'user_x') })).status).toBe(400);
    expect((await call('POST', '/api/clerk/webhook', { raw: '{}', origin: null })).status).toBe(400);
    expect(await count('x1991.users')).toBe(0);
  });

  test('user.created / updated / deleted keep the mirror in step; replays are no-ops', async () => {
    const data = { id: 'user_w1', first_name: 'Wanda', last_name: 'Web', primary_email_address_id: 'e2', email_addresses: [{ id: 'e1', email_address: 'old@x.example' }, { id: 'e2', email_address: 'wanda@x.example' }] };
    const first = await send({ type: 'user.created', data }, { id: 'msg_1' });
    expect(first.body).toEqual({ received: true, duplicate: false, handled: true });
    expect(await query('SELECT id, email, name FROM x1991.users')).toEqual([{ id: 'user_w1', email: 'wanda@x.example', name: 'Wanda Web' }]);
    await send({ type: 'user.updated', data: { ...data, first_name: 'Wendy' } }, { id: 'msg_2' });
    expect((await query<{ name: string }>('SELECT name FROM x1991.users'))[0]!.name).toBe('Wendy Web');
    // A redelivery of the first event must not roll the name back.
    const replay = await send({ type: 'user.created', data }, { id: 'msg_1' });
    expect(replay.body).toMatchObject({ duplicate: true, handled: false });
    expect((await query<{ name: string }>('SELECT name FROM x1991.users'))[0]!.name).toBe('Wendy Web');
    await send({ type: 'user.deleted', data: { id: 'user_w1', deleted: true } }, { id: 'msg_3' });
    expect(await count('x1991.users')).toBe(0);
  });

  test('organizationMembership.deleted removes the role override and notification subscriptions for that organisation only', async () => {
    const { admin, project } = await workspace('team');
    const person = await colleague(admin);
    await setRoleOverride(admin.orgId, person.userId, 'viewer');
    await call('PUT', `/api/orgs/${admin.orgId}/projects/${project.id}/notifications`, { cookie: person.cookie });
    const other = await workspace('team');
    const there = await actor({ user: person.userId, org: other.org });
    await call('PUT', `/api/orgs/${other.org}/projects/${other.project.id}/notifications`, { cookie: there.cookie });

    const res = await send({ type: 'organizationMembership.deleted', data: { organization: { id: admin.orgId }, public_user_data: { user_id: person.userId } } });
    expect(res.body.handled).toBe(true);
    expect(await query('SELECT 1 FROM parity.member_roles WHERE user_id = $1', [person.userId])).toHaveLength(0);
    expect(await query('SELECT org_id FROM x1991.memberships WHERE user_id = $1', [person.userId])).toEqual([{ org_id: other.org }]);
    expect(await query('SELECT project_id FROM parity.notification_subscriptions WHERE user_id = $1', [person.userId])).toEqual([{ project_id: other.project.id }]);
  });

  test('organization.updated renames; organization.deleted soft-deletes, cuts access and schedules the purge', async () => {
    const { admin, project, token } = await workspace('team');
    await send({ type: 'organization.updated', data: { id: admin.orgId, name: 'Renamed Ltd', slug: admin.orgSlug } });
    expect((await call('GET', '/api/auth/me', { cookie: admin.cookie })).body.org.name).toBe('Renamed Ltd');

    await send({ type: 'organization.deleted', data: { id: admin.orgId, deleted: true } });
    const row = (await query<{ deleted_at: number | null }>('SELECT deleted_at FROM x1991.organizations WHERE id = $1', [admin.orgId]))[0]!;
    expect(row.deleted_at).toBeGreaterThan(0);
    expect((await call('GET', `/api/orgs/${admin.orgId}/projects`, { cookie: admin.cookie })).status).toBe(409);
    expect((await ingest(token.secret, makeReport())).status).toBe(401);
    const purge = (await query<{ purge_after: number; requested_at: number }>('SELECT purge_after, requested_at FROM parity.org_purges WHERE org_id = $1', [admin.orgId]))[0]!;
    expect(purge.purge_after - purge.requested_at).toBe(7 * 24 * 3600 * 1000);
    // Data is still there until the purge runs (see retention tests).
    expect(await query('SELECT 1 FROM parity.projects WHERE id = $1', [project.id])).toHaveLength(1);
  });

  test('user.updated moves notification subscriptions to the new address', async () => {
    const { admin, project } = await workspace('team');
    await call('PUT', `/api/orgs/${admin.orgId}/projects/${project.id}/notifications`, { cookie: admin.cookie });
    await send({ type: 'user.updated', data: { id: admin.userId, first_name: 'A', primary_email_address_id: 'e1', email_addresses: [{ id: 'e1', email_address: 'new@address.example' }] } });
    expect(await query('SELECT email FROM parity.notification_subscriptions')).toEqual([{ email: 'new@address.example' }]);
  });

  test('organization.created and organizationMembership.created populate the mirror ahead of first sign-in', async () => {
    await send({ type: 'organization.created', data: { id: 'org_new', name: 'New Co', slug: 'new-co' } });
    await send({ type: 'organizationMembership.created', data: { role: 'org:admin', organization: { id: 'org_new', name: 'New Co', slug: 'new-co' }, public_user_data: { user_id: 'user_new', identifier: 'n@new.example', first_name: 'Nia' } } });
    expect(await query('SELECT slug, name FROM x1991.organizations WHERE id = $1', ['org_new'])).toEqual([{ slug: 'new-co', name: 'New Co' }]);
    expect(await query('SELECT role FROM x1991.memberships WHERE org_id = $1', ['org_new'])).toEqual([{ role: 'org:admin' }]);
    expect((await send({ type: 'session.created', data: { id: 'sess_1' } })).body.handled).toBe(false);
  });
});

test('createProject helper still works for members promoted in Clerk', async () => {
  const admin = await actor();
  const second = await colleague(admin, 'org:admin');
  await setPlan(admin.orgId, 'pro');
  expect((await createProject(second, 'two')).slug).toBe('two');
});
