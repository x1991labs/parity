/** Analytics port, migrations runner, retention, audit hygiene. */
import { mkdtempSync, writeFileSync, copyFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import { capture, getAnalytics, setAnalyticsForTests, type AnalyticsEvent } from '../src/server/adapters/analytics/index.ts';
import { createPostHog } from '../src/server/adapters/analytics/posthog.ts';
import { takeToken } from '../src/server/adapters/ratelimit/index.ts';
import { background, flushBackground } from '../src/server/background.ts';
import { getDb, query } from '../src/server/db.ts';
import { appliedMigrations, applyMigrations, listMigrationFiles, migrationsDir } from '../src/server/migrate.ts';
import { purgeExpired } from '../src/server/retention.ts';
import { actor, call, colleague, createProject, ingest, makeReport, resetDb, setPlan, shutdown, workspace } from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

const DAY = 24 * 3600 * 1000;
const count = async (table: string): Promise<number> => (await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`))[0]!.n;

describe('analytics', () => {
  function recorder() {
    const events: AnalyticsEvent[] = [];
    setAnalyticsForTests({ name: 'test', capture: async (e) => void events.push(e) });
    return events;
  }

  test('server-side events carry ids only — never report content, emails or tokens', async () => {
    const events = recorder();
    const { admin, project, token } = await workspace('team');
    const run = (await ingest(token.secret, makeReport())).body.run.id;
    await call('PUT', `/api/orgs/${admin.orgId}/runs/${run}/reviews`, { cookie: admin.cookie, body: { scenario_id: 'get-order', difference_id: 'd1', classification: 'intentional', note: 'secret note' } });
    await call('POST', `/api/orgs/${admin.orgId}/billing/checkout`, { cookie: admin.cookie, body: { plan: 'pro' } });
    await flushBackground();
    expect(events.map((e) => e.event)).toEqual(['plan_changed', 'project_created', 'run_ingested', 'review_classified', 'plan_changed', 'checkout_started']);
    const byName = Object.fromEntries(events.map((e) => [e.event, e]));
    expect(byName.project_created).toMatchObject({ distinctId: admin.userId, orgId: admin.orgId, properties: { product: 'parity', project_id: project.id } });
    expect(byName.run_ingested).toMatchObject({ distinctId: admin.orgId, properties: { project_id: project.id, run_id: run, verdict: 'fail', scenarios: 2 } });
    expect(byName.review_classified!.properties).toEqual({ product: 'parity', project_id: project.id, run_id: run, count: 1 });
    expect(byName.checkout_started!.properties).toMatchObject({ plan: 'pro', provider: 'local' });
    const everything = JSON.stringify(events);
    for (const forbidden of [admin.email, token.secret, 'secret note', 'Scenario get-order', 'baseline.example.test', '$.total']) expect(everything).not.toContain(forbidden);
  });

  test('properties are sanitised: emails, long strings, objects and odd keys are dropped', async () => {
    const events = recorder();
    capture('run_ingested', { orgId: 'org_1', properties: { ok: 'run_1', n: 3, flag: true, email: 'a@b.example', long: 'x'.repeat(101), nested: { a: 1 }, 'Bad-Key': 'v', list: [1] } });
    await flushBackground();
    expect(events[0]!.properties).toEqual({ product: 'parity', ok: 'run_1', n: 3, flag: true });
  });

  test('failures are swallowed: a throwing provider never affects the request', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      setAnalyticsForTests({ name: 'test', capture: async () => { throw new Error('posthog is down'); } });
      const admin = await actor();
      expect((await call('POST', `/api/orgs/${admin.orgId}/projects`, { cookie: admin.cookie, body: { name: 'p' } })).status).toBe(201);
      await flushBackground();
      // Synchronous throws are contained too.
      setAnalyticsForTests({ name: 'test', capture: () => { throw new Error('sync boom'); } });
      expect(() => capture('project_created', { orgId: 'org_1' })).not.toThrow();
      await flushBackground();
      expect(error.mock.calls.map((c) => c.join(' ')).join('\n')).toContain('background task "analytics:project_created" failed');
    } finally {
      error.mockRestore();
    }
  });

  test('PostHog adapter: capture API payload with injected fetch', async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const posthog = createPostHog({ key: 'phc_public', host: 'https://eu.i.posthog.com', fetch: (async (url: string, init: RequestInit) => { requests.push({ url, init }); return new Response('{"status":"Ok"}', { status: 200 }); }) as never });
    await posthog.capture({ event: 'run_ingested', distinctId: 'org_1', orgId: 'org_1', properties: { product: 'parity', run_id: 'run_1' }, timestamp: '2026-11-28T10:00:00.000Z' });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.url).toBe('https://eu.i.posthog.com/i/v0/e/');
    expect(requests[0]!.init.method).toBe('POST');
    expect(JSON.parse(requests[0]!.init.body as string)).toEqual({
      api_key: 'phc_public',
      event: 'run_ingested',
      distinct_id: 'org_1',
      timestamp: '2026-11-28T10:00:00.000Z',
      properties: { product: 'parity', run_id: 'run_1', $process_person_profile: false, $geoip_disable: true, $groups: { organization: 'org_1' } },
    });
    const failing = createPostHog({ key: 'k', host: 'https://h', fetch: (async () => new Response('', { status: 500 })) as never });
    await expect(failing.capture({ event: 'run_ingested', distinctId: 'x', orgId: null, properties: {}, timestamp: '' })).rejects.toThrow(/PostHog capture failed \(500\)/);
  });

  test('the provider is chosen by environment variables; /me exposes the public key for the browser', async () => {
    expect(getAnalytics().name).toBe('none');
    process.env.ANALYTICS_PROVIDER = 'console';
    expect(getAnalytics().name).toBe('console');
    delete process.env.ANALYTICS_PROVIDER;
    process.env.POSTHOG_KEY = 'phc_public';
    process.env.POSTHOG_HOST = 'https://eu.i.posthog.com/';
    expect(getAnalytics().name).toBe('posthog');
    expect((await call('GET', '/api/auth/me')).body.features.analytics).toEqual({ provider: 'posthog', key: 'phc_public', host: 'https://eu.i.posthog.com' });
    process.env.ANALYTICS_PROVIDER = 'none';
    expect(getAnalytics().name).toBe('none');
    expect((await call('GET', '/api/auth/me')).body.features.analytics).toBeNull();
  });

  test('background(): failures are logged by task name only and never reject', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      background('leaky', async () => { throw new Error('contains-a-secret-value'); });
      await flushBackground();
      expect(JSON.stringify(error.mock.calls)).not.toContain('contains-a-secret-value');
      expect(JSON.stringify(error.mock.calls)).toContain('leaky');
    } finally {
      error.mockRestore();
    }
  });
});

describe('migrations', () => {
  test('files are ordered, timestamped and self-recording in their own schema ledger', async () => {
    const files = listMigrationFiles();
    expect(files).toEqual(['20261128170000_x1991_platform.sql', '20261128170100_parity_product.sql', '20261128180000_parity_usage_quotas.sql', '20261128190000_parity_run_coverage.sql', '20261128200000_x1991_usage_ledger.sql', '20261128210000_parity_managed_execution.sql', '20261129000000_parity_managed_probes.sql', '20261129010000_parity_managed_credential_check.sql']);
    expect(await query('SELECT name FROM x1991.schema_migrations ORDER BY name')).toEqual([{ name: '20261128170000_x1991_platform' }, { name: '20261128200000_x1991_usage_ledger' }]);
    expect(await query('SELECT name FROM parity.schema_migrations ORDER BY name')).toEqual([{ name: '20261128170100_parity_product' }, { name: '20261128180000_parity_usage_quotas' }, { name: '20261128190000_parity_run_coverage' }, { name: '20261128210000_parity_managed_execution' }, { name: '20261129000000_parity_managed_probes' }, { name: '20261129010000_parity_managed_credential_check' }]);
    expect([...(await appliedMigrations(await getDb()))].sort()).toEqual(files.map((f) => f.replace('.sql', '')));
  });

  test('the runner is idempotent, and every file can be re-run by any tool without the runner', async () => {
    const db = await getDb();
    const again = await applyMigrations(db);
    expect(again).toEqual({ applied: [], skipped: ['20261128170000_x1991_platform', '20261128170100_parity_product', '20261128180000_parity_usage_quotas', '20261128190000_parity_run_coverage', '20261128200000_x1991_usage_ledger', '20261128210000_parity_managed_execution', '20261129000000_parity_managed_probes', '20261129010000_parity_managed_credential_check'] });
    const { admin } = await workspace('team');
    const { readFileSync } = await import('node:fs');
    for (const file of listMigrationFiles()) {
      await db.script(readFileSync(path.join(migrationsDir(), file), 'utf8')); // as psql / the Supabase CLI would
    }
    expect(await count('x1991.schema_migrations')).toBe(2);
    expect(await count('parity.schema_migrations')).toBe(6);
    // Data survived the re-run.
    expect((await call('GET', `/api/orgs/${admin.orgId}/projects`, { cookie: admin.cookie })).body.projects).toHaveLength(1);
  });

  test('new files are applied once, in order; a failing or non-recording file rolls back and stops', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'parity-migrations-'));
    for (const file of readdirSync(migrationsDir())) copyFileSync(path.join(migrationsDir(), file), path.join(dir, file));
    writeFileSync(
      path.join(dir, '20270101000000_add_probe.sql'),
      `create table if not exists parity.probe (id int primary key);
       insert into parity.schema_migrations (name) values ('20270101000000_add_probe') on conflict (name) do nothing;`,
    );
    writeFileSync(path.join(dir, 'README.md'), 'ignored');
    writeFileSync(path.join(dir, 'not_a_migration.sql'), 'select 1/0;');
    const db = await getDb();
    try {
      expect((await applyMigrations(db, dir)).applied).toEqual(['20270101000000_add_probe']);
      expect((await applyMigrations(db, dir)).applied).toEqual([]);
      expect(await count('parity.probe')).toBe(0);

      writeFileSync(path.join(dir, '20270102000000_broken.sql'), 'create table parity.half_done (id int); select 1/0;');
      await expect(applyMigrations(db, dir)).rejects.toThrow();
      expect(await query("SELECT to_regclass('parity.half_done') AS t")).toEqual([{ t: null }]);

      writeFileSync(path.join(dir, '20270102000000_broken.sql'), 'create table parity.forgot_to_record (id int);');
      await expect(applyMigrations(db, dir)).rejects.toThrow(/did not record itself/);
      expect(await query("SELECT to_regclass('parity.forgot_to_record') AS t")).toEqual([{ t: null }]);
    } finally {
      await db.script("drop table if exists parity.probe; delete from parity.schema_migrations where name like '2027%';");
    }
  });
});

describe('retention', () => {
  test('runs past the plan-bounded retention are purged with their rows and blobs; newer runs stay', async () => {
    const { admin, project, token } = await workspace('pro');
    const old = (await ingest(token.secret, makeReport())).body.run.id;
    const recent = (await ingest(token.secret, makeReport())).body.run.id;
    await flushBackground(); // let the opportunistic post-ingest purge finish first
    await query('UPDATE parity.runs SET created_at = $1 WHERE id = $2', [Date.now() - 100 * DAY, old]);
    await query('UPDATE parity.runs SET created_at = $1 WHERE id = $2', [Date.now() - 80 * DAY, recent]);
    const result = await purgeExpired();
    expect(result).toMatchObject({ runs_deleted: 1, blobs_purged: 1 });
    expect(await query('SELECT id FROM parity.runs')).toEqual([{ id: recent }]);
    expect((await query<{ key: string }>('SELECT key FROM parity.blobs')).map((b) => b.key)).toEqual([`parity/${admin.orgId}/${project.id}/${recent}/0`]);
    expect(await query('SELECT DISTINCT run_id FROM parity.scenarios')).toEqual([{ run_id: recent }]);
    const audit = await query<{ metadata: any; actor_user_id: string | null }>("SELECT metadata, actor_user_id FROM parity.audit_log WHERE action = 'retention.purge'");
    expect(audit).toEqual([{ metadata: { runs_deleted: 1, retention_days: 90 }, actor_user_id: null }]);
    expect((await purgeExpired()).runs_deleted).toBe(0);
  });

  test('the plan bounds the project setting: a downgrade to free purges at 7 days whatever the project says', async () => {
    const { admin, project, token } = await workspace('pro');
    await call('PATCH', `/api/orgs/${admin.orgId}/projects/${project.id}`, { cookie: admin.cookie, body: { retention_days: 365 } });
    const run = (await ingest(token.secret, makeReport())).body.run.id;
    await flushBackground();
    await query('UPDATE parity.runs SET created_at = $1 WHERE id = $2', [Date.now() - 10 * DAY, run]);
    expect((await purgeExpired()).runs_deleted).toBe(0);
    await setPlan(admin.orgId, 'free');
    expect((await purgeExpired()).runs_deleted).toBe(1);
    expect(await count('parity.blobs')).toBe(0);
  });

  test('opportunistic purge after ingest touches only that project', async () => {
    const a = await workspace('free');
    const b = await workspace('free');
    const oldA = (await ingest(a.token.secret, makeReport())).body.run.id;
    const oldB = (await ingest(b.token.secret, makeReport())).body.run.id;
    await flushBackground();
    await query('UPDATE parity.runs SET created_at = $1', [Date.now() - 8 * DAY]);
    const fresh = (await ingest(a.token.secret, makeReport())).body.run.id;
    await flushBackground();
    expect((await query<{ id: string }>('SELECT id FROM parity.runs ORDER BY id')).map((r) => r.id).sort()).toEqual([fresh, oldB].sort());
    expect(oldA).not.toBe(fresh);
  });

  test('a deleted organisation is purged after the grace period: product data, blobs, roles and subscription go; other organisations are untouched', async () => {
    const gone = await workspace('team');
    const stays = await workspace('team');
    const member = await colleague(gone.admin);
    await call('PUT', `/api/orgs/${gone.org}/members/${member.userId}/role`, { cookie: gone.admin.cookie, body: { role: 'viewer' } });
    await ingest(gone.token.secret, makeReport());
    await ingest(stays.token.secret, makeReport());
    const now = Date.now();
    await query('UPDATE x1991.organizations SET deleted_at = $2 WHERE id = $1', [gone.org, now]);
    await query('INSERT INTO parity.org_purges (org_id, requested_at, purge_after) VALUES ($1, $2, $3)', [gone.org, now, now + 7 * DAY]);
    // Not yet due.
    expect((await purgeExpired({ now: now + 6 * DAY })).orgs_purged).toBe(0);
    expect(await count('parity.projects')).toBe(2);
    const result = await purgeExpired({ now: now + 8 * DAY });
    expect(result.orgs_purged).toBe(1);
    expect(await query('SELECT org_id FROM parity.projects')).toEqual([{ org_id: stays.org }]);
    expect(await count('parity.runs')).toBe(1);
    expect((await query<{ key: string }>('SELECT key FROM parity.blobs')).every((b) => b.key.startsWith(`parity/${stays.org}/`))).toBe(true);
    expect(await count('parity.blobs')).toBe(1);
    expect(await query('SELECT 1 FROM parity.member_roles WHERE org_id = $1', [gone.org])).toHaveLength(0);
    expect(await query("SELECT org_id FROM x1991.subscriptions WHERE product = 'parity'")).toEqual([{ org_id: stays.org }]);
    expect((await query<{ purged_at: number | null }>('SELECT purged_at FROM parity.org_purges'))[0]!.purged_at).toBe(now + 8 * DAY);
    expect((await purgeExpired({ now: now + 9 * DAY })).orgs_purged).toBe(0);
  });

  test('a purge request for an organisation that is not deleted is dropped, not executed', async () => {
    const { org } = await workspace('team');
    await query('INSERT INTO parity.org_purges (org_id, requested_at, purge_after) VALUES ($1, 1, 1)', [org]);
    expect((await purgeExpired()).orgs_purged).toBe(0);
    expect(await count('parity.projects')).toBe(1);
    expect(await count('parity.org_purges')).toBe(0);
  });

  test('old webhook ids and finished outbox rows are trimmed; audit only when asked', async () => {
    const { admin } = await workspace('team');
    const old = Date.now() - 100 * DAY;
    await query("INSERT INTO x1991.webhook_events (provider, event_id, received_at) VALUES ('stripe', 'evt_old', $1), ('stripe', 'evt_new', $2)", [old, Date.now()]);
    await query(
      `INSERT INTO x1991.email_outbox (id, product, template, to_email, idempotency_key, status, next_attempt_at, created_at, updated_at)
       VALUES ('e1', 'parity', 't', 'a@x.example', 'k1', 'sent', 0, $1, $1), ('e2', 'parity', 't', 'a@x.example', 'k2', 'queued', $2, $1, $1), ('e3', 'ledger', 't', 'a@x.example', 'k3', 'sent', 0, $1, $1)`,
      [old, Date.now() + DAY],
    );
    await query('UPDATE parity.audit_log SET created_at = created_at').catch(() => {}); // append-only: rejected, harmless
    const before = await count('parity.audit_log');
    const result = await purgeExpired();
    expect(await query('SELECT event_id FROM x1991.webhook_events')).toEqual([{ event_id: 'evt_new' }]);
    expect((await query<{ id: string }>('SELECT id FROM x1991.email_outbox ORDER BY id')).map((r) => r.id)).toEqual(['e2', 'e3']);
    expect(result.audit_deleted).toBe(0);
    expect(await count('parity.audit_log')).toBe(before);
    expect(admin.orgId).toMatch(/^org_/);
  });
});

describe('audit log', () => {
  test('is append-only at the database level', async () => {
    await workspace('team');
    await expect(query("UPDATE parity.audit_log SET action = 'tampered'")).rejects.toThrow(/append-only/);
  });

  test('project audit is scoped to the project; entries never contain token secrets', async () => {
    const { admin, project, token } = await workspace('team');
    const other = await createProject(admin, 'other');
    await ingest(token.secret, makeReport());
    const res = await call('GET', `/api/orgs/${admin.orgId}/projects/${project.id}/audit`, { cookie: admin.cookie });
    expect(res.body.entries.map((e: any) => e.action)).toEqual(['ingest.run', 'token.create', 'project.create']);
    expect(res.body.entries.every((e: any) => e.project_id === project.id)).toBe(true);
    expect(res.body.entries[0]).toMatchObject({ actor: { user_id: null, token_id: token.id }, target: { type: 'run' }, metadata: { verdict: 'fail', scenarios: 2, pull_request: 7 } });
    expect((await call('GET', `/api/orgs/${admin.orgId}/projects/${other.id}/audit`, { cookie: admin.cookie })).body.entries.map((e: any) => e.action)).toEqual(['project.create']);
    expect(JSON.stringify(await query('SELECT * FROM parity.audit_log'))).not.toContain(token.secret);
  });
});

describe('rate limiter and health', () => {
  test('token bucket: burst, refill, retry-after, unlimited at 0', () => {
    const t0 = 1_000_000;
    expect([1, 2, 3].map(() => takeToken('k', 2, 60_000, t0).allowed)).toEqual([true, true, false]);
    expect(takeToken('k', 2, 60_000, t0).retryAfter).toBe(30);
    expect(takeToken('k', 2, 60_000, t0 + 30_000).allowed).toBe(true);
    expect(takeToken('other', 2, 60_000, t0).allowed).toBe(true);
    expect(takeToken('unlimited', 0, 60_000, t0)).toEqual({ allowed: true, retryAfter: 0 });
  });

  test('wrong tokens are throttled per address without affecting valid ones', async () => {
    const { token } = await workspace('team');
    const statuses: number[] = [];
    for (let i = 0; i < 32; i++) statuses.push((await ingest('pty_wrong', {}, { headers: { 'x-forwarded-for': '203.0.113.9' } })).status);
    expect(statuses.slice(0, 30).every((s) => s === 401)).toBe(true);
    expect(statuses.slice(30)).toEqual([429, 429]);
    expect((await ingest(token.secret, makeReport(), { headers: { 'x-forwarded-for': '203.0.113.9' } })).status).toBe(201);
  });

  test('GET /api/health needs no session and reveals nothing about tenants', async () => {
    const res = await call('GET', '/api/health');
    expect(res.body).toEqual({ ok: true, auth_mode: 'local' });
  });
});
