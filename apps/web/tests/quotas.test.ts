/** Quotas and spending safeguards: enforced on the server, plan-aware, env-overridable, audited. */
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { EmailMessage, EmailProvider } from '@x1991/email';
import { capture, setAnalyticsForTests, type AnalyticsEvent } from '../src/server/adapters/analytics/index.ts';
import { setEmailProviderForTests } from '../src/server/adapters/email/index.ts';
import { flushBackground } from '../src/server/background.ts';
import { query, withRequestScope } from '../src/server/db.ts';
import { PLAN_QUOTAS, entitlementsFor, quotasFor } from '../src/server/entitlements.ts';
import { INGEST_BODY_BYTES_CEILING, INGEST_BODY_BYTES_DEFAULT, config } from '../src/server/env.ts';
import { processOutbox } from '../src/server/outbox.ts';
import { GLOBAL_SCOPE, counterValue, dayPeriod, formatBytes, monthPeriod, nextDay, nextMonth, purgeOldCounters, release, reserve } from '../src/server/quotas.ts';
import { purgeExpired } from '../src/server/retention.ts';
import { actor, call, colleague, createProject, createToken, ingest, makeReport, passingReport, resetDb, scenario, setPlan, setRoleOverride, shutdown, step, workspace } from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

const count = async (table: string, where = 'true'): Promise<number> => (await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table} WHERE ${where}`))[0]!.n;
const audit = (orgId: string | null, action: string) =>
  query<{ action: string; target_id: string; metadata: Record<string, unknown>; org_id: string | null; actor_token_id: string | null }>(
    `SELECT action, target_id, metadata, org_id, actor_token_id FROM parity.audit_log WHERE action = $2 AND ${orgId === null ? 'org_id IS NULL AND $1::text IS NULL' : 'org_id = $1'} ORDER BY seq`,
    [orgId, action],
  );
const usage = (who: { orgId: string; cookie: string }) => call('GET', `/api/orgs/${who.orgId}/usage`, { cookie: who.cookie });

/** A report whose artifacts are roughly `kilobytes` of incompressible payload. */
function heavyReport(kilobytes: number) {
  let seed = 1234567 + kilobytes;
  const noise = (length: number) => {
    let out = '';
    while (out.length < length) {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      out += seed.toString(36);
    }
    return out.slice(0, length);
  };
  return makeReport({
    scenarios: Array.from({ length: kilobytes }, (_, i) =>
      scenario(`heavy-${i}`, [step('get', [], { baseline: { response: { status: 200, headers: {}, body: { noise: noise(1500) }, body_bytes: 1, duration_ms: 1 } } })]),
    ),
  });
}

function fakeProvider() {
  const sent: EmailMessage[] = [];
  const provider: EmailProvider = { name: 'resend', send: async (message) => (sent.push(message), { id: `msg_${sent.length}` }) };
  setEmailProviderForTests(provider);
  return sent;
}

describe('plan quotas', () => {
  test('defaults per plan, and every one can be overridden per deployment', () => {
    expect(PLAN_QUOTAS).toEqual({
      free: { runs_per_day: 25, runs_per_month: 300, storage_bytes: 250 * 1024 ** 2, scenarios_stored: 50_000, tokens_per_project: 2, emails_per_day: 10 },
      pro: { runs_per_day: 300, runs_per_month: 5000, storage_bytes: 5 * 1024 ** 3, scenarios_stored: 2_000_000, tokens_per_project: 10, emails_per_day: 50 },
      team: { runs_per_day: 1000, runs_per_month: 20000, storage_bytes: 25 * 1024 ** 3, scenarios_stored: 10_000_000, tokens_per_project: 25, emails_per_day: 200 },
    });
    expect(quotasFor('free')).toEqual(PLAN_QUOTAS.free);
    Object.assign(process.env, { PARITY_QUOTA_FREE_RUNS_PER_DAY: '7', PARITY_QUOTA_FREE_STORAGE_BYTES: 'unlimited', PARITY_QUOTA_PRO_RUNS_PER_DAY: 'not-a-number', PARITY_QUOTA_TEAM_EMAILS_PER_DAY: '0' });
    expect(quotasFor('free')).toMatchObject({ runs_per_day: 7, storage_bytes: null, runs_per_month: 300 });
    expect(quotasFor('pro').runs_per_day).toBe(300); // garbage is ignored, never "unlimited"
    expect(quotasFor('team').emails_per_day).toBe(0);
    expect(quotasFor({ plan: 'enterprise' })).toMatchObject({ runs_per_day: 7 }); // unknown plans are free
    expect(entitlementsFor('free').quotas.runs_per_day).toBe(7);
  });

  test('windows are UTC days and months', () => {
    const t = Date.UTC(2026, 11, 31, 23, 59, 59);
    expect([dayPeriod(t), monthPeriod(t)]).toEqual(['d:2026-12-31', 'm:2026-12']);
    expect(new Date(nextDay(t)).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(new Date(nextMonth(t)).toISOString()).toBe('2027-01-01T00:00:00.000Z');
    expect(new Date(nextMonth(Date.UTC(2026, 1, 10))).toISOString()).toBe('2026-03-01T00:00:00.000Z');
    expect([formatBytes(512), formatBytes(1536), formatBytes(250 * 1024 ** 2), formatBytes(5 * 1024 ** 3)]).toEqual(['512 B', '1.5 KB', '250 MB', '5 GB']);
  });

  test('a reservation is atomic: the last unit is taken exactly once', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => reserve('org_x', 'runs', 'd:2026-01-01', 3)));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.filter((r) => !r.ok).every((r) => r.value === 3)).toBe(true);
    expect(await counterValue('org_x', 'runs', 'd:2026-01-01')).toBe(3);
    expect(await reserve('org_x', 'runs', 'd:2026-01-01', null)).toEqual({ ok: true, value: 4 }); // null = unlimited
    expect(await reserve('org_y', 'runs', 'd:2026-01-01', 0)).toEqual({ ok: false, value: 0 }); // 0 = nothing allowed
    await release('org_x', 'runs', 'd:2026-01-01', 10);
    expect(await counterValue('org_x', 'runs', 'd:2026-01-01')).toBe(0); // never negative
  });
});

describe('runs per day and per month', () => {
  test('the daily quota refuses the next upload with the limit, the usage and the reset time', async () => {
    const { admin, token } = await workspace('free');
    process.env.PARITY_QUOTA_FREE_RUNS_PER_DAY = '2';
    expect((await ingest(token.secret, passingReport())).status).toBe(201);
    expect((await ingest(token.secret, passingReport())).status).toBe(201);
    const before = Date.now();
    const refused = await ingest(token.secret, passingReport());
    expect(refused.status).toBe(402);
    expect(refused.body.error).toMatchObject({ code: 'quota_exceeded', quota: 'runs_per_day', limit: 2, used: 2, scope: 'organization', current_plan: 'free' });
    expect(refused.body.error.message).toMatch(/daily limit of 2 runs.*resets at/);
    expect(Date.parse(refused.body.error.resets_at)).toBe(nextDay(before));
    const retryAfter = Number(refused.headers.get('retry-after'));
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(86_400);
    expect(await count('parity.runs')).toBe(2);
    expect(await count('parity.blobs')).toBe(2); // nothing of the refused upload was stored

    // Shown in the workspace.
    const u = (await usage(admin)).body;
    expect(u.runs_per_day).toEqual({ used: 2, limit: 2, resets_at: new Date(nextDay(before)).toISOString() });
    expect(u.runs_per_month).toMatchObject({ used: 2, limit: 300 });

    // A higher plan raises the quota at once.
    await setPlan(admin.orgId, 'pro');
    expect((await ingest(token.secret, passingReport())).status).toBe(201);
  });

  test('refusals are audited once per quota per day, however often the client retries', async () => {
    const { admin, token } = await workspace('free');
    process.env.PARITY_QUOTA_FREE_RUNS_PER_DAY = '1';
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await ingest(token.secret, passingReport());
      for (let i = 0; i < 5; i++) expect((await ingest(token.secret, passingReport())).status).toBe(402);
      const entries = await audit(admin.orgId, 'quota.exceeded');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ target_id: 'runs_per_day', actor_token_id: token.id, metadata: { quota: 'runs_per_day', limit: 1, used: 1, scope: 'organization' } });
      expect(await counterValue(admin.orgId, 'rejected:runs_per_day', dayPeriod(Date.now()))).toBe(5);
      expect(warn.mock.calls.filter((c) => String(c[0]).includes('quota reached: runs_per_day'))).toHaveLength(1);
    } finally {
      warn.mockRestore();
    }
  });

  test('the monthly quota, and duplicates do not count', async () => {
    const { admin, token } = await workspace('free');
    process.env.PARITY_QUOTA_FREE_RUNS_PER_MONTH = '2';
    const report = passingReport();
    expect((await ingest(token.secret, report)).status).toBe(201);
    for (let i = 0; i < 3; i++) expect((await ingest(token.secret, report)).body.duplicate).toBe(true);
    expect((await usage(admin)).body.runs_per_month.used).toBe(1);
    expect((await ingest(token.secret, passingReport())).status).toBe(201);
    const refused = await ingest(token.secret, passingReport());
    expect(refused.body.error).toMatchObject({ code: 'quota_exceeded', quota: 'runs_per_month', limit: 2, used: 2 });
    expect(Date.parse(refused.body.error.resets_at)).toBe(nextMonth(Date.now()));
    // Once a quota is exhausted, uploads are refused before the body is read — a re-upload included.
    expect((await ingest(token.secret, report)).status).toBe(402);
  });

  test('concurrent uploads cannot overshoot the quota', async () => {
    const { token } = await workspace('free');
    process.env.PARITY_QUOTA_FREE_RUNS_PER_DAY = '3';
    const results = await Promise.all(Array.from({ length: 7 }, () => ingest(token.secret, passingReport())));
    expect(results.map((r) => r.status).sort()).toEqual([201, 201, 201, 402, 402, 402, 402]);
    expect(await count('parity.runs')).toBe(3);
    // No artifacts are left behind by the refused uploads.
    expect(await count('parity.blobs')).toBe(3);
  });

  test('quotas are per organisation: one exhausted workspace does not affect another', async () => {
    const a = await workspace('free');
    const b = await workspace('free');
    process.env.PARITY_QUOTA_FREE_RUNS_PER_DAY = '1';
    expect((await ingest(a.token.secret, passingReport())).status).toBe(201);
    expect((await ingest(a.token.secret, passingReport())).status).toBe(402);
    expect((await ingest(b.token.secret, passingReport())).status).toBe(201);
    expect(await audit(b.org, 'quota.exceeded')).toHaveLength(0);
  });
});

describe('stored artifact bytes', () => {
  test('bytes are tracked per run and per organisation, and follow every kind of delete', async () => {
    const { admin, token, project } = await workspace('team');
    const first = await ingest(token.secret, heavyReport(4));
    const second = await ingest(token.secret, heavyReport(6));
    const runs = await query<{ id: string; artifact_bytes: number; org_id: string }>('SELECT id, artifact_bytes, org_id FROM parity.runs ORDER BY created_at');
    expect(runs.every((r) => r.org_id === admin.orgId && r.artifact_bytes > 3000)).toBe(true);
    const total = runs.reduce((n, r) => n + r.artifact_bytes, 0);
    let u = (await usage(admin)).body;
    expect(u.storage_bytes).toEqual({ used: total, limit: 25 * 1024 ** 3, resets_at: null });
    expect(u.runs_stored).toBe(2);

    // Deleting one run gives its bytes back.
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/runs/${first.body.run.id}`, { cookie: admin.cookie })).status).toBe(200);
    u = (await usage(admin)).body;
    expect(u.storage_bytes.used).toBe(runs.find((r) => r.id === second.body.run.id)!.artifact_bytes);
    expect(u.runs_stored).toBe(1);

    // Deleting the project (a cascade) gives back the rest.
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/projects/${project.id}`, { cookie: admin.cookie })).status).toBe(200);
    u = (await usage(admin)).body;
    expect(u.storage_bytes.used).toBe(0);
    expect(u.runs_stored).toBe(0);
    expect(u.projects).toEqual({ used: 0, limit: null, resets_at: null });
  });

  test('an upload past the cap is refused with a clear message and stores nothing', async () => {
    const { admin, token } = await workspace('pro');
    process.env.PARITY_QUOTA_PRO_STORAGE_BYTES = '12000';
    expect((await ingest(token.secret, heavyReport(5))).status).toBe(201);
    const used = (await usage(admin)).body.storage_bytes.used;
    const blobs = await count('parity.blobs');
    const refused = await ingest(token.secret, heavyReport(8));
    expect(refused.status).toBe(402);
    expect(refused.body.error).toMatchObject({ code: 'quota_exceeded', quota: 'storage_bytes', limit: 12000, used, resets_at: null, scope: 'organization', current_plan: 'pro' });
    expect(refused.body.error.message).toMatch(/artifact storage limit of 11\.7 KB\. Delete old runs, shorten retention or upgrade the plan\./);
    expect(refused.headers.get('retry-after')).toBeNull();
    expect(await count('parity.runs')).toBe(1);
    expect(await count('parity.blobs')).toBe(blobs);
    expect(await audit(admin.orgId, 'quota.exceeded')).toHaveLength(1);
    // Something that still fits is accepted.
    expect((await ingest(token.secret, heavyReport(2))).status).toBe(201);
    // Once the cap is reached, uploads are refused before the body is even read.
    process.env.PARITY_QUOTA_PRO_STORAGE_BYTES = '1000';
    expect((await ingest(token.secret, passingReport())).body.error.quota).toBe('storage_bytes');
  });

  test('stored scenarios (PostgreSQL rows) are capped too, counted by the server and not by the report', async () => {
    const { admin, token } = await workspace('free');
    process.env.PARITY_QUOTA_FREE_SCENARIOS_STORED = '10';
    const many = (n: number, lie?: number) => {
      const report = makeReport({ scenarios: Array.from({ length: n }, (_, i) => scenario(`s${i}`, [step('get')])) });
      if (lie !== undefined) report.summary.total = lie;
      return report;
    };
    const first = await ingest(token.secret, many(6));
    expect(first.status).toBe(201);
    expect((await usage(admin)).body.scenarios_stored).toEqual({ used: 6, limit: 10, resets_at: null });
    // A report that understates itself in its summary is still counted row by row.
    const refused = await ingest(token.secret, many(5, 0));
    expect(refused.status).toBe(402);
    expect(refused.body.error).toMatchObject({ code: 'quota_exceeded', quota: 'scenarios_stored', limit: 10, used: 6, resets_at: null });
    expect(refused.body.error.message).toMatch(/limit of 10 stored scenarios\. Delete old runs, shorten retention or upgrade the plan\./);
    expect(await count('parity.scenarios')).toBe(6);
    expect((await ingest(token.secret, many(4, 0))).status).toBe(201);
    expect((await usage(admin)).body.scenarios_stored.used).toBe(10);
    // Full: refused before the body is read; deleting a run frees the rows.
    expect((await ingest(token.secret, many(1))).body.error.quota).toBe('scenarios_stored');
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/runs/${first.body.run.id}`, { cookie: admin.cookie })).status).toBe(200);
    expect((await usage(admin)).body.scenarios_stored.used).toBe(4);
    expect((await ingest(token.secret, many(6))).status).toBe(201);
  });

  test('retention frees space: purged runs no longer count', async () => {
    const { admin, token, project } = await workspace('pro');
    await ingest(token.secret, heavyReport(4));
    expect((await usage(admin)).body.storage_bytes.used).toBeGreaterThan(0);
    await purgeExpired({ projectId: project.id, now: Date.now() + 400 * 86_400_000 });
    const u = (await usage(admin)).body;
    expect(u.storage_bytes.used).toBe(0);
    expect(u.runs_stored).toBe(0);
    expect(await count('parity.blobs')).toBe(0);
  });
});

describe('tokens per project', () => {
  test('active tokens are capped per project; revoking frees a slot; the cap is race-safe', async () => {
    const { admin, project, token } = await workspace('free'); // one token already
    const path = `/api/orgs/${admin.orgId}/projects/${project.id}/tokens`;
    const create = () => call('POST', path, { cookie: admin.cookie, body: { name: 'ci' } });
    const results = await Promise.all([create(), create(), create()]);
    expect(results.map((r) => r.status).sort()).toEqual([201, 402, 402]);
    const refused = results.find((r) => r.status === 402)!;
    expect(refused.body.error).toMatchObject({ code: 'quota_exceeded', quota: 'tokens_per_project', limit: 2, used: 2, resets_at: null });
    expect(refused.body.error.message).toContain('Revoke a token you no longer use.');
    expect(await audit(admin.orgId, 'quota.exceeded')).toHaveLength(1);
    expect((await call('DELETE', `${path}/${token.id}`, { cookie: admin.cookie })).status).toBe(200);
    expect((await create()).status).toBe(201);
    // Another project has its own budget.
    await setPlan(admin.orgId, 'pro');
    const other = await createProject(admin, 'other');
    await createToken(admin, other.id);
    expect((await usage(admin)).body.limits.tokens_per_project).toBe(10);
  });
});

describe('email quotas and the circuit breaker', () => {
  async function failedRun(subscribers: number) {
    const ws = await workspace('team');
    const path = `/api/orgs/${ws.org}/projects/${ws.project.id}/notifications`;
    await call('PUT', path, { cookie: ws.admin.cookie });
    for (let i = 1; i < subscribers; i++) await call('PUT', path, { cookie: (await colleague(ws.admin)).cookie });
    return ws;
  }
  const rows = () => query<{ status: string; attempts: number; last_error: string | null; next_attempt_at: number }>('SELECT status, attempts, last_error, next_attempt_at FROM x1991.email_outbox ORDER BY status, id');

  test('the organisation quota holds the rest back: still queued, no attempt spent, sent the next day', async () => {
    const ws = await failedRun(3);
    process.env.PARITY_QUOTA_TEAM_EMAILS_PER_DAY = '1';
    const sent = fakeProvider();
    const now = Date.now();
    await ingest(ws.token.secret, makeReport());
    await flushBackground();
    expect(sent).toHaveLength(1);
    const state = await rows();
    expect(state.map((r) => r.status)).toEqual(['queued', 'queued', 'sent']);
    for (const held of state.filter((r) => r.status === 'queued')) {
      expect(held).toMatchObject({ attempts: 0, last_error: 'held: daily email quota of the organisation reached' });
      expect(held.next_attempt_at).toBeGreaterThan(now);
      expect(held.next_attempt_at).toBeLessThanOrEqual(nextDay(now));
    }
    expect((await usage(ws.admin)).body.emails_per_day).toMatchObject({ used: 1, limit: 1 });
    const entries = await audit(ws.org, 'quota.exceeded');
    expect(entries).toHaveLength(1);
    expect(entries[0]!.metadata).toMatchObject({ quota: 'emails_per_day', limit: 1, used: 1 });

    // Later the same day: still held. A held email is tried again after thirty minutes, or at the start of the
    // next UTC day when that comes first. So one second before midnight the two are either tried and held again
    // (the usual case) or, when this test runs in the last half hour of a UTC day, not yet due at all. Either way
    // nothing is sent today. (This used to assert `deferred: 2` unconditionally, and failed after 23:30 UTC.)
    const retryAt = Math.max(...state.filter((r) => r.status === 'queued').map((r) => r.next_attempt_at));
    const dueToday = retryAt <= nextDay(now) - 1000;
    expect(await processOutbox({ now: nextDay(now) - 1000 })).toMatchObject({ sent: 0, deferred: dueToday ? 2 : 0 });
    expect(sent).toHaveLength(1);
    // The next day: one more goes out.
    expect(await processOutbox({ now: nextDay(now) + 1000 })).toMatchObject({ sent: 1, deferred: 1 });
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map((m) => m.to)).size).toBe(2);
  });

  test('the deployment-wide cap is a circuit breaker: everything left stays queued and it is logged and audited', async () => {
    const a = await failedRun(2);
    const b = await failedRun(2);
    process.env.PARITY_GLOBAL_EMAILS_PER_DAY = '1';
    const sent = fakeProvider();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      await ingest(a.token.secret, makeReport());
      await ingest(b.token.secret, makeReport());
      await flushBackground();
      expect(sent).toHaveLength(1);
      const state = await rows();
      expect(state.filter((r) => r.status === 'sent')).toHaveLength(1);
      const held = state.filter((r) => r.status === 'queued');
      expect(held).toHaveLength(3); // never dropped
      expect(held.every((r) => r.attempts === 0 && r.last_error === 'held: daily email cap of the service reached')).toBe(true);
      // The organisation that was refused did not lose any of its own quota.
      expect(await counterValue(GLOBAL_SCOPE, 'emails', dayPeriod(Date.now()))).toBe(1);
      expect((await counterValue(a.org, 'emails', dayPeriod(Date.now()))) + (await counterValue(b.org, 'emails', dayPeriod(Date.now())))).toBe(1);
      const entries = await audit(null, 'safeguard.triggered');
      expect(entries).toHaveLength(1);
      expect(entries[0]).toMatchObject({ target_id: 'global_emails_per_day', metadata: { limit: 1, used: 1, scope: 'deployment' } });
      expect(warn.mock.calls.some((c) => String(c[0]).includes('quota reached: global_emails_per_day (deployment)'))).toBe(true);
      // Raising the cap (or the next day) lets the queue drain.
      process.env.PARITY_GLOBAL_EMAILS_PER_DAY = 'unlimited';
      expect(await processOutbox({ now: Date.now() + 31 * 60_000 })).toMatchObject({ sent: 3, deferred: 0 });
      expect(sent).toHaveLength(4);
    } finally {
      warn.mockRestore();
    }
  });

  test('a failed send gives its reservation back', async () => {
    const ws = await failedRun(1);
    process.env.PARITY_QUOTA_TEAM_EMAILS_PER_DAY = '1';
    let calls = 0;
    setEmailProviderForTests({ name: 'resend', send: async () => (++calls === 1 ? Promise.reject(new TypeError('socket hang up')) : { id: 'msg_ok' }) });
    await ingest(ws.token.secret, makeReport());
    await flushBackground();
    expect(await counterValue(ws.org, 'emails', dayPeriod(Date.now()))).toBe(0);
    // Counted on the day of the retry, which in the last two minutes of a UTC day is the next one.
    const retry = Date.now() + 120_000;
    expect(await processOutbox({ now: retry })).toMatchObject({ sent: 1 });
    expect(await counterValue(ws.org, 'emails', dayPeriod(retry))).toBe(1);
  });
});

describe('deployment-wide safeguards', () => {
  test('the kill switch: 503 with a clear message, before any token or body is looked at', async () => {
    const { admin, token } = await workspace();
    process.env.PARITY_INGEST_DISABLED = '1';
    for (const secret of [token.secret, 'pty_not-a-token', null]) {
      const res = await ingest(secret, passingReport());
      expect(res.status).toBe(503);
      expect(res.body.error).toMatchObject({ code: 'ingest_disabled' });
      expect(res.body.error.message).toMatch(/temporarily switched off/);
      expect(res.headers.get('retry-after')).toBe('3600');
    }
    expect(await count('parity.runs')).toBe(0);
    expect((await usage(admin)).body.ingest_enabled).toBe(false);
    // Only the exact value 1 switches it off; reading keeps working.
    process.env.PARITY_INGEST_DISABLED = 'false';
    expect((await ingest(token.secret, passingReport())).status).toBe(201);
    expect((await usage(admin)).body.ingest_enabled).toBe(true);
  });

  test('the daily ingest cap of the whole deployment', async () => {
    const a = await workspace('team');
    const b = await workspace('team');
    process.env.PARITY_GLOBAL_INGEST_PER_DAY = '2';
    expect((await ingest(a.token.secret, passingReport())).status).toBe(201);
    expect((await ingest(b.token.secret, passingReport())).status).toBe(201);
    const refused = await ingest(a.token.secret, passingReport());
    expect(refused.status).toBe(503);
    expect(refused.body.error).toMatchObject({ code: 'quota_exceeded', quota: 'global_ingest_per_day', scope: 'deployment' });
    // The deployment's own numbers are not a tenant's business.
    expect(refused.body.error).not.toHaveProperty('limit');
    expect(refused.body.error).not.toHaveProperty('used');
    expect(refused.body.error.current_plan).toBeUndefined();
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await ingest(b.token.secret, passingReport())).status).toBe(503);
    // Audited once for the deployment, not per organisation.
    const entries = await query<{ org_id: string | null }>("SELECT org_id FROM parity.audit_log WHERE action = 'safeguard.triggered'");
    expect(entries).toHaveLength(1);
    // The organisations' own counters were not charged for refused uploads.
    expect((await usage(a.admin)).body.runs_per_day.used).toBe(1);
    process.env.PARITY_GLOBAL_INGEST_PER_DAY = 'unlimited';
    expect((await ingest(a.token.secret, passingReport())).status).toBe(201);
  });

  test('the ingest body limit defaults to 8 MiB and cannot be raised past 20 MiB', () => {
    expect(INGEST_BODY_BYTES_DEFAULT).toBe(8 * 1024 * 1024);
    expect(config.limits.ingestBodyBytes).toBe(INGEST_BODY_BYTES_DEFAULT);
    process.env.PARITY_INGEST_MAX_BODY_BYTES = String(20 * 1024 * 1024);
    expect(config.limits.ingestBodyBytes).toBe(INGEST_BODY_BYTES_CEILING);
    process.env.PARITY_INGEST_MAX_BODY_BYTES = String(500 * 1024 * 1024);
    expect(config.limits.ingestBodyBytes).toBe(INGEST_BODY_BYTES_CEILING);
    process.env.PARITY_INGEST_MAX_BODY_BYTES = '1024';
    expect(config.limits.ingestBodyBytes).toBe(1024);
  });

  test('analytics is best effort and capped per request', async () => {
    const events: AnalyticsEvent[] = [];
    setAnalyticsForTests({ name: 'test', capture: async (event) => void events.push(event) });
    await withRequestScope(async () => {
      for (let i = 0; i < 12; i++) capture('run_ingested', { orgId: 'org_x', properties: { n: i } });
    });
    await flushBackground();
    expect(events).toHaveLength(5);
    process.env.PARITY_ANALYTICS_MAX_EVENTS_PER_REQUEST = '2';
    await withRequestScope(async () => {
      for (let i = 0; i < 12; i++) capture('run_ingested', { orgId: 'org_x', properties: { n: i } });
    });
    await flushBackground();
    expect(events).toHaveLength(7);
  });

  test('old counters are swept by the cron purge', async () => {
    const now = Date.UTC(2026, 10, 28);
    await reserve('org_x', 'runs', 'd:2026-11-28', null);
    await reserve('org_x', 'runs', 'd:2026-10-01', null);
    await reserve('org_x', 'runs', 'm:2026-11', null);
    await reserve('org_x', 'runs', 'm:2025-01', null);
    expect(await purgeOldCounters(now)).toBe(2);
    expect((await query<{ period: string }>('SELECT period FROM parity.usage_counters ORDER BY period')).map((r) => r.period)).toEqual(['d:2026-11-28', 'm:2026-11']);
  });
});

describe('GET /api/orgs/:org/usage', () => {
  test('any member reads it, viewers included; other organisations and signed-out callers do not', async () => {
    const { admin, token } = await workspace('free');
    const viewer = await colleague(admin);
    await setRoleOverride(admin.orgId, viewer.userId, 'viewer');
    await ingest(token.secret, passingReport());
    const res = await usage(viewer);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      plan: 'free',
      ingest_enabled: true,
      runs_per_day: { used: 1, limit: 25 },
      runs_per_month: { used: 1, limit: 300 },
      storage_bytes: { limit: 250 * 1024 ** 2, resets_at: null },
      scenarios_stored: { used: 1, limit: 50_000, resets_at: null },
      emails_per_day: { used: 0, limit: 10 },
      projects: { used: 1, limit: 1, resets_at: null },
      runs_stored: 1,
      limits: { tokens_per_project: 2, scenarios_per_run: 10_000, report_bytes: 8 * 1024 * 1024, scenario_bytes: 1024 * 1024, ingest_per_minute_per_token: 60 },
    });
    expect(res.body.storage_bytes.used).toBeGreaterThan(0);
    const outsider = await actor();
    expect((await call('GET', `/api/orgs/${admin.orgId}/usage`, { cookie: outsider.cookie })).status).toBe(404);
    expect((await call('GET', `/api/orgs/${admin.orgId}/usage`)).status).toBe(401);
    // The plan's quotas are also part of the organisation's entitlements.
    const org = await call('GET', `/api/orgs/${admin.orgId}`, { cookie: admin.cookie });
    expect(org.body.org.entitlements.quotas).toEqual(PLAN_QUOTAS.free);
  });

  test('`unlimited` overrides read as null', async () => {
    const { admin } = await workspace('team');
    Object.assign(process.env, { PARITY_QUOTA_TEAM_RUNS_PER_DAY: 'unlimited', PARITY_QUOTA_TEAM_STORAGE_BYTES: 'none' });
    const u = (await usage(admin)).body;
    expect(u.runs_per_day.limit).toBeNull();
    expect(u.storage_bytes.limit).toBeNull();
    expect(u.runs_per_month.limit).toBe(20_000);
  });
});
