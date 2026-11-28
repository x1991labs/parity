/** The plan → capability matrix, enforced through the API. */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { CAPABILITIES, MANAGED_EXECUTION_LIMITS, NAMED_ENTITLEMENTS, PLAN_DEFINITIONS, managedLimitsFor, unimplementedEntitlements, can, canReview, defaultRoleFor, effectiveRetentionDays, entitlementsFor, planOf, requiredPlanFor } from '../src/server/entitlements.ts';
import { actor, call, colleague, createProject, ingest, makeReport, resetDb, setPlan, shutdown, workspace } from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

describe('entitlement map', () => {
  test('the matrix', () => {
    const matrix = Object.fromEntries(CAPABILITIES.map((c) => [c, (['free', 'pro', 'team'] as const).map((p) => can(p, c))]));
    expect(matrix).toEqual({
      ingest: [true, true, true],
      full_workspace: [false, true, true],
      review: [false, true, true],
      review_by_members: [false, false, true],
      team_members: [false, false, true],
      org_default_policy: [false, false, true],
      audit_log: [false, false, true],
      configurable_retention: [false, true, true],
      run_notifications: [false, true, true],
      managed_execution: [false, true, true],
    });
    expect(PLAN_DEFINITIONS.free.limits).toEqual({ max_projects: 1, default_retention_days: 7, max_retention_days: 7, max_seats: 1, ci_trial_days: 14 });
    expect(PLAN_DEFINITIONS.pro.limits).toEqual({ max_projects: null, default_retention_days: 90, max_retention_days: 365, max_seats: 1, ci_trial_days: null });
    expect(PLAN_DEFINITIONS.team.limits).toEqual({ ...PLAN_DEFINITIONS.pro.limits, max_seats: null });
    expect([PLAN_DEFINITIONS.pro.price, PLAN_DEFINITIONS.team.price]).toEqual([
      { amount_usd: 9.99, per: 'month' },
      { amount_usd: 19.99, per: 'seat_month', proposed: true },
    ]);
  });

  test('helpers', () => {
    expect(planOf('enterprise')).toBe('free');
    expect(planOf({ plan: 'team' })).toBe('team');
    expect(requiredPlanFor('review')).toBe('pro');
    expect(requiredPlanFor('audit_log')).toBe('team');
    expect(effectiveRetentionDays('free', 365)).toBe(7);
    expect(effectiveRetentionDays('pro', null)).toBe(90);
    expect(effectiveRetentionDays('pro', 30)).toBe(30);
    expect(effectiveRetentionDays('team', 9999)).toBe(365);
    expect([canReview('pro', 'admin'), canReview('pro', 'member'), canReview('team', 'member'), canReview('team', 'viewer'), canReview('free', 'admin'), canReview('team', null)]).toEqual([true, false, true, false, false, false]);
    expect([defaultRoleFor('org:admin'), defaultRoleFor('org:member'), defaultRoleFor('org:billing'), defaultRoleFor(null)]).toEqual(['admin', 'member', 'member', 'member']);
    expect(entitlementsFor('free').capabilities.ingest).toBe(true);
  });
});

describe('the plans as the owner defined them (28 November 2026)', () => {
  const named = (plan: 'free' | 'pro' | 'team') => NAMED_ENTITLEMENTS.filter((e) => e.plans.includes(plan)).map((e) => e.id);

  test('what each plan names', () => {
    expect(named('free')).toEqual(['local_comparisons', 'interactive_reports', 'limited_history', 'ci_trial']);
    expect(named('pro')).toEqual([
      'local_comparisons', 'interactive_reports', 'continuous_ci', 'managed_execution', 'scheduled_comparisons', 'extended_history', 'notifications', 'automation', 'single_user',
    ]);
    // Team is everything in Pro except the one-user restriction, plus the collaboration set.
    const pro = named('pro').filter((id) => id !== 'single_user');
    expect(named('team').filter((id) => pro.includes(id))).toEqual(pro);
    expect(named('team').filter((id) => !pro.includes(id))).toEqual(['shared_workspaces', 'review_workflows', 'organization_policies', 'roles_permissions', 'audit_history']);
  });

  test('prices: Pro $9.99 a month for one user, Team $19.99 per seat and still only proposed', () => {
    expect(PLAN_DEFINITIONS.free.price).toEqual({ amount_usd: 0, per: null });
    expect(PLAN_DEFINITIONS.pro.price).toEqual({ amount_usd: 9.99, per: 'month' });
    expect(PLAN_DEFINITIONS.pro.limits.max_seats).toBe(1);
    expect(PLAN_DEFINITIONS.team.price).toEqual({ amount_usd: 19.99, per: 'seat_month', proposed: true });
  });

  test('the named entitlements with nothing behind them are exactly these', () => {
    // Changing this list is a claim that something was built (or un-built). Check the code first.
    expect(unimplementedEntitlements().map((e) => e.id)).toEqual(['ci_trial', 'managed_execution', 'scheduled_comparisons', 'automation', 'single_user', 'shared_workspaces']);
    for (const entry of NAMED_ENTITLEMENTS) expect(entry.basis.length, entry.id).toBeGreaterThan(20);
  });

  test('Free has no managed execution and no environment variable can give it any', () => {
    expect(can('free', 'managed_execution')).toBe(false);
    expect(MANAGED_EXECUTION_LIMITS.free).toEqual({ default_spend_limit_micro_usd: 0, max_spend_limit_micro_usd: 0, max_run_seconds: 0 });
    process.env.PARITY_MANAGED_FREE_DEFAULT_SPEND_LIMIT_MICRO_USD = '9000000';
    process.env.PARITY_MANAGED_FREE_MAX_SPEND_LIMIT_MICRO_USD = '9000000';
    process.env.PARITY_MANAGED_FREE_MAX_RUN_SECONDS = '900';
    expect(managedLimitsFor('free')).toEqual(MANAGED_EXECUTION_LIMITS.free);
  });

  test('managed execution limits of Pro and Team are configuration', () => {
    expect(managedLimitsFor('pro')).toEqual({ default_spend_limit_micro_usd: 5_000_000, max_spend_limit_micro_usd: 100_000_000, max_run_seconds: 900 });
    expect(managedLimitsFor('team')).toEqual({ default_spend_limit_micro_usd: 5_000_000, max_spend_limit_micro_usd: 500_000_000, max_run_seconds: 900 });
    process.env.PARITY_MANAGED_PRO_DEFAULT_SPEND_LIMIT_MICRO_USD = '1000000';
    process.env.PARITY_MANAGED_PRO_MAX_RUN_SECONDS = '300';
    expect(managedLimitsFor('pro')).toEqual({ default_spend_limit_micro_usd: 1_000_000, max_spend_limit_micro_usd: 100_000_000, max_run_seconds: 300 });
    expect(managedLimitsFor('team').max_run_seconds).toBe(900);
  });
});

describe('enforced through the API', () => {
  test('projects: free has one, pro is unlimited; the limit is race-safe', async () => {
    const admin = await actor();
    const path = `/api/orgs/${admin.orgId}/projects`;
    const results = await Promise.all([1, 2, 3].map((i) => call('POST', path, { cookie: admin.cookie, body: { name: `p${i}` } })));
    expect(results.map((r) => r.status).sort()).toEqual([201, 402, 402]);
    const blocked = results.find((r) => r.status === 402)!;
    expect(blocked.body.error).toMatchObject({ code: 'plan_required', required_plan: 'pro', limit: 'max_projects' });
    await setPlan(admin.orgId, 'pro');
    expect((await call('POST', path, { cookie: admin.cookie, body: { name: 'more' } })).status).toBe(201);
  });

  test('retention: fixed on free, configurable up to 365 days on pro', async () => {
    const admin = await actor();
    const project = await createProject(admin);
    expect(project).toMatchObject({ retention_days: null, effective_retention_days: 7 });
    const path = `/api/orgs/${admin.orgId}/projects/${project.id}`;
    const free = await call('PATCH', path, { cookie: admin.cookie, body: { retention_days: 30 } });
    expect(free.status).toBe(402);
    expect(free.body.error).toMatchObject({ required_plan: 'pro', capability: 'configurable_retention' });
    await setPlan(admin.orgId, 'pro');
    expect((await call('GET', path, { cookie: admin.cookie })).body.project.effective_retention_days).toBe(90);
    expect((await call('PATCH', path, { cookie: admin.cookie, body: { retention_days: 30 } })).body.project.effective_retention_days).toBe(30);
    expect((await call('PATCH', path, { cookie: admin.cookie, body: { retention_days: 366 } })).status).toBe(400);
    // After a downgrade the plan bounds the stored setting.
    await setPlan(admin.orgId, 'free');
    expect((await call('GET', path, { cookie: admin.cookie })).body.project).toMatchObject({ retention_days: 30, effective_retention_days: 7 });
  });

  test('audit log, org default policy and role overrides are Team', async () => {
    const { admin, project } = await workspace('pro');
    const person = await colleague(admin);
    const base = `/api/orgs/${admin.orgId}`;
    const gated: [string, string, unknown, string][] = [
      ['GET', `${base}/audit`, undefined, 'audit_log'],
      ['GET', `${base}/projects/${project.id}/audit`, undefined, 'audit_log'],
      ['PATCH', base, { default_policy: { unexpected_changes: 'warn', environment_errors: 'fail', inconclusive: 'ignore' } }, 'org_default_policy'],
      ['PUT', `${base}/members/${person.userId}/role`, { role: 'viewer' }, 'team_members'],
    ];
    for (const [method, path, body, capability] of gated) {
      const res = await call(method, path, { cookie: admin.cookie, body });
      expect(res.status, `${method} ${path}`).toBe(402);
      expect(res.body.error).toMatchObject({ code: 'plan_required', required_plan: 'team', capability, current_plan: 'pro' });
    }
    await setPlan(admin.orgId, 'team');
    for (const [method, path, body] of gated) expect((await call(method, path, { cookie: admin.cookie, body })).status, `${method} ${path}`).toBe(200);
  });

  test('notifications are Pro and Team, not Free', async () => {
    const { admin, project } = await workspace('free');
    const path = `/api/orgs/${admin.orgId}/projects/${project.id}/notifications`;
    const free = await call('PUT', path, { cookie: admin.cookie });
    expect(free.status).toBe(402);
    expect(free.body.error).toMatchObject({ code: 'plan_required', required_plan: 'pro', capability: 'run_notifications', current_plan: 'free' });
    for (const plan of ['pro', 'team'] as const) {
      await setPlan(admin.orgId, plan);
      expect((await call('PUT', path, { cookie: admin.cookie })).status, plan).toBe(200);
    }
  });

  test('the org default policy seeds new projects (Team only)', async () => {
    const { admin } = await workspace('team');
    const policy = { unexpected_changes: 'warn', environment_errors: 'ignore', inconclusive: 'fail' };
    const set = await call('PATCH', `/api/orgs/${admin.orgId}`, { cookie: admin.cookie, body: { default_policy: policy } });
    expect(set.body.org.default_policy).toEqual(policy);
    expect((await createProject(admin, 'with-default')).policy).toEqual(policy);
    expect((await createProject(admin, 'explicit', { policy: { inconclusive: 'ignore' } })).policy).toEqual({ ...policy, inconclusive: 'ignore' });
    await setPlan(admin.orgId, 'pro');
    expect((await createProject(admin, 'after-downgrade')).policy).toEqual({ unexpected_changes: 'fail', environment_errors: 'fail', inconclusive: 'warn' });
    // Clearing is always allowed.
    expect((await call('PATCH', `/api/orgs/${admin.orgId}`, { cookie: admin.cookie, body: { default_policy: null } })).status).toBe(200);
    expect((await call('PATCH', `/api/orgs/${admin.orgId}`, { cookie: admin.cookie, body: { default_policy: { unexpected_changes: 'explode' } } })).status).toBe(400);
  });

  test('/me and run detail expose entitlements so the UI can gate without guessing', async () => {
    const { admin, token } = await workspace('free');
    const me = await call('GET', '/api/auth/me', { cookie: admin.cookie });
    expect(me.body.org).toMatchObject({ plan: 'free', can_review: false, entitlements: { plan: 'free', capabilities: { full_workspace: false, ingest: true }, limits: { max_projects: 1 } } });
    const run = (await ingest(token.secret, makeReport())).body.run.id;
    expect((await call('GET', `/api/orgs/${admin.orgId}/runs/${run}`, { cookie: admin.cookie })).body.can_review).toBe(false);
    await setPlan(admin.orgId, 'team', 5);
    expect((await call('GET', '/api/auth/me', { cookie: admin.cookie })).body.org).toMatchObject({ plan: 'team', seats: 5, subscription_status: 'active', can_review: true });
  });

  test('projects: validation, slugs, update, delete, audit', async () => {
    const { admin } = await workspace('team');
    const base = `/api/orgs/${admin.orgId}/projects`;
    const created = await call('POST', base, {
      cookie: admin.cookie,
      body: { name: 'Billing API', repository_url: 'https://github.com/x1991labs/parity', environments: { baseline: { label: 'prod', url: 'https://api.example.com', notes: 'read replica' } } },
    });
    expect(created.body.project).toMatchObject({ slug: 'billing-api', repository_url: 'https://github.com/x1991labs/parity', environments: { baseline: { label: 'prod', url: 'https://api.example.com' }, candidate: { label: 'candidate' } } });
    expect((await call('POST', base, { cookie: admin.cookie, body: { name: 'Billing API' } })).body.project.slug).toBe('billing-api-2');
    expect((await call('POST', base, { cookie: admin.cookie, body: { name: 'x', slug: 'billing-api' } })).body.error.code).toBe('slug_taken');
    expect((await call('POST', base, { cookie: admin.cookie, body: { name: 'x', repository_url: 'javascript:alert(1)' } })).status).toBe(400);
    expect((await call('POST', base, { cookie: admin.cookie, body: { name: '' } })).status).toBe(400);
    expect((await call('POST', base, { cookie: admin.cookie, raw: 'x'.repeat(300_000), headers: { 'content-type': 'application/json' } })).status).toBe(413);
    const id = created.body.project.id;
    const patched = await call('PATCH', `${base}/billing-api`, { cookie: admin.cookie, body: { description: 'payments', policy: { inconclusive: 'fail' } } });
    expect(patched.body.project).toMatchObject({ id, description: 'payments', policy: { unexpected_changes: 'fail', inconclusive: 'fail' } });
    const list = await call('GET', base, { cookie: admin.cookie });
    expect(list.body.projects.map((p: any) => [p.slug, p.run_count, p.latest_run, p.unreviewed_changes])).toContainEqual(['billing-api', 0, null, 0]);
    expect((await call('DELETE', `${base}/${id}`, { cookie: admin.cookie })).body).toEqual({ ok: true });
    expect((await call('GET', `${base}/${id}`, { cookie: admin.cookie })).status).toBe(404);
    const audit = await call('GET', `/api/orgs/${admin.orgId}/audit?limit=3`, { cookie: admin.cookie });
    expect(audit.body.entries.map((e: any) => e.action)).toEqual(['project.delete', 'project.update', 'project.create']);
    expect(audit.body.entries[1].metadata).toEqual({ before: { description: '', policy: { unexpected_changes: 'fail', environment_errors: 'fail', inconclusive: 'warn' } }, after: { description: 'payments', policy: { unexpected_changes: 'fail', environment_errors: 'fail', inconclusive: 'fail' } } });
    expect(audit.body.next_cursor).not.toBeNull();
    const next = await call('GET', `/api/orgs/${admin.orgId}/audit?limit=100&cursor=${audit.body.next_cursor}`, { cookie: admin.cookie });
    expect(next.body.entries.length).toBeGreaterThan(0);
    expect(next.body.next_cursor).toBeNull();
  });
});
