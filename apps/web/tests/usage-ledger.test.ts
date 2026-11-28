/**
 * Usage accounting for managed execution (the x1991 usage ledger).
 *
 * Owner's rules, each with at least one test below: per-second metering,
 * atomic reservations, customer-set hard limits, no billing for queue time,
 * no billing for failures attributable to us, per-run cost visibility,
 * monthly consolidated statements, promotional credits, independence from
 * Stripe, no live billing.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { exec, getDb, query } from '../src/server/db.ts';
import {
  MICRO_USD_PER_USD,
  adjustUsage,
  billableUnits,
  computeStatement,
  costMicroUsd,
  creditBalances,
  currentRate,
  formatMicroUsd,
  grantCredit,
  microUsdToCents,
  periodOf,
  registerUsageProduct,
  releaseExpiredReservations,
  releaseUsage,
  reserveUsage,
  setRate,
  settleUsage,
  spentInPeriod,
  heldOpen,
  verifyOpenReservations,
  voidCredit,
  refusalError,
  type ReserveResult,
} from '../src/server/usage-ledger.ts';
import { actor, auditActions, authOf, call, colleague, resetDb, setPlan, setRoleOverride, shutdown, unique, type Actor } from './helpers.ts';

beforeEach(async () => {
  await resetDb();
  process.env.PARITY_MANAGED_EXECUTION = '1';
});
afterAll(shutdown);

const USD = MICRO_USD_PER_USD;
const RATE = 50; // µ$ per runner-second: $0.00005, $0.18 an hour
/** A fixed "now" inside one month, so tests do not depend on the calendar. */
const T0 = Date.UTC(2027, 2, 10, 12, 0, 0);
const MARCH = '2027-03';

async function proOrg(plan: 'free' | 'pro' | 'team' = 'pro'): Promise<Actor> {
  const admin = await actor();
  await setPlan(admin.orgId, plan);
  return admin;
}

const reserve = (orgId: string, maxUnits: number | undefined, extra: Partial<Parameters<typeof reserveUsage>[0]> = {}) =>
  reserveUsage({ orgId, product: 'parity', meter: 'runner_second', subjectId: unique('mrun_'), maxUnits, now: T0, ...extra });

function ok(result: ReserveResult): Extract<ReserveResult, { ok: true }> {
  if (!result.ok) throw new Error(`expected a reservation, got ${result.reason}: ${result.message}`);
  return result;
}

/** Reserve (for exactly `seconds`) and settle a completed run of `seconds`. */
async function run(orgId: string, seconds: number, now = T0) {
  const r = ok(await reserve(orgId, Math.max(1, seconds), { now }));
  return settleUsage({ orgId, product: 'parity', reservationId: r.reservation.id, startedAt: now, endedAt: now + seconds * 1000, outcome: 'completed', now });
}

async function setLimit(orgId: string, microUsd: number | null): Promise<void> {
  await exec(
    `INSERT INTO x1991.usage_accounts (org_id, product, hard_limit_micro_usd, created_at, updated_at) VALUES ($1, 'parity', $2, 0, 0)
     ON CONFLICT (org_id, product) DO UPDATE SET hard_limit_micro_usd = EXCLUDED.hard_limit_micro_usd`,
    [orgId, microUsd],
  );
}

describe('money is integer micro-dollars; the rounding rules', () => {
  test('the provisional rate is $0.00005 per runner-second, which is exactly $0.18 an hour', async () => {
    const rate = await currentRate('parity', 'runner_second');
    expect(rate).toMatchObject({ rate_micro_usd: 50, unit: 'second' });
    expect(rate.note).toMatch(/provisional/i);
    expect(costMicroUsd(1, rate.rate_micro_usd)).toBe(50);
    expect(costMicroUsd(3600, rate.rate_micro_usd)).toBe(180_000);
    expect(formatMicroUsd(50)).toBe('$0.00005');
    expect(formatMicroUsd(180_000)).toBe('$0.18');
    expect(formatMicroUsd(5 * USD)).toBe('$5.00');
    expect(formatMicroUsd(-1_234_567)).toBe('-$1.234567');
  });

  test('R1: execution time becomes whole runner-seconds, rounded up; zero stays zero', () => {
    expect([0, 1, 999, 1000, 1001, 59_999, 60_000, 60_001].map(billableUnits)).toEqual([0, 1, 1, 1, 2, 60, 60, 61]);
    expect(billableUnits(-5)).toBe(0);
    expect(billableUnits(Number.NaN)).toBe(0);
  });

  test('R2: units × rate is exact, and refuses to be inexact', () => {
    // The float trap this design avoids: 0.00005 * 3 !== 0.00015 in binary floating point.
    expect(0.00005 * 3 === 0.00015).toBe(false);
    expect(costMicroUsd(3, 50)).toBe(150);
    expect(costMicroUsd(86_400 * 31, 50)).toBe(133_920_000);
    expect(() => costMicroUsd(1.5, 50)).toThrow();
    expect(() => costMicroUsd(10, 0.5)).toThrow();
    expect(() => costMicroUsd(-1, 50)).toThrow();
    expect(() => costMicroUsd(Number.MAX_SAFE_INTEGER, 50)).toThrow(/exact integer range/);
  });

  test('R3: a statement total becomes cents once, half up; a negative total is not payable', () => {
    expect([0, 1, 4_999, 5_000, 5_001, 10_000, 14_999, 15_000, 1_994_999, 1_995_000].map(microUsdToCents)).toEqual([0, 0, 0, 1, 1, 1, 1, 2, 199, 200]);
    expect(microUsdToCents(-50_000)).toBe(0);
    expect(() => microUsdToCents(0.5)).toThrow();
  });

  test('every money column is bigint: there is no float or numeric in the usage tables', async () => {
    const columns = await query<{ table_name: string; column_name: string; data_type: string }>(
      `SELECT table_name, column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'x1991' AND table_name LIKE 'usage_%' ORDER BY 1, 2`,
    );
    expect(columns.length).toBeGreaterThan(30);
    expect(columns.filter((c) => /real|double|numeric|money|decimal/.test(c.data_type))).toEqual([]);
    for (const c of columns.filter((x) => /micro_usd|units$/.test(x.column_name))) expect(c.data_type, `${c.table_name}.${c.column_name}`).toBe('bigint');
  });
});

describe('entitlement gates', () => {
  test('Free is refused whatever its limit and whatever credits it holds', async () => {
    const free = await proOrg('free');
    await setLimit(free.orgId, 100 * USD);
    await grantCredit({ orgId: free.orgId, product: 'parity', amountMicroUsd: 50 * USD, expiresAt: null, reason: 'promo', now: T0 });
    const refused = await reserve(free.orgId, 10);
    expect(refused).toMatchObject({ ok: false, reason: 'plan_excluded', requiredPlan: 'pro', currentPlan: 'free' });
    if (!refused.ok) {
      expect(refused.message).toMatch(/not part of the Free plan/);
      expect(refusalError(refused)).toMatchObject({ status: 402, code: 'plan_required' });
    }
    expect(await query('SELECT 1 FROM x1991.usage_ledger WHERE kind = $1', ['reservation'])).toHaveLength(0);
  });

  test('Pro and Team have access', async () => {
    for (const plan of ['pro', 'team'] as const) {
      const org = await proOrg(plan);
      expect((await reserve(org.orgId, 10)).ok, plan).toBe(true);
    }
  });

  test('a workspace that is downgraded to Free can no longer reserve', async () => {
    const org = await proOrg('pro');
    expect((await reserve(org.orgId, 10)).ok).toBe(true);
    await setPlan(org.orgId, 'free');
    expect(await reserve(org.orgId, 10)).toMatchObject({ ok: false, reason: 'plan_excluded' });
  });

  test('the deployment switch is checked before anything else and is off by default', async () => {
    const org = await proOrg();
    delete process.env.PARITY_MANAGED_EXECUTION;
    const refused = await reserve(org.orgId, 10);
    expect(refused).toMatchObject({ ok: false, reason: 'managed_execution_disabled' });
    if (!refused.ok) expect(refusalError(refused).status).toBe(503);
    // Even Free gets this answer rather than a plan prompt: the feature does not exist yet.
    const free = await proOrg('free');
    expect(await reserve(free.orgId, 10)).toMatchObject({ ok: false, reason: 'managed_execution_disabled' });
  });

  test('the plan caps how long one reservation can be', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 100_000));
    expect(r.maxUnits).toBe(900);
    expect(r.heldMicroUsd).toBe(900 * RATE);
    expect(ok(await reserve(org.orgId, undefined)).maxUnits).toBe(900);
    for (const bad of [0, -1, 1.5, Number.NaN]) expect(await reserve(org.orgId, bad), String(bad)).toMatchObject({ ok: false, reason: 'invalid_estimate' });
  });
});

describe('hard spending limit', () => {
  test('the default is conservative: $5 a month', async () => {
    const org = await proOrg();
    const usage = await call('GET', `/api/orgs/${org.orgId}/managed-usage`, { cookie: org.cookie });
    expect(usage.status).toBe(200);
    expect(usage.body).toMatchObject({ limit_micro_usd: 5 * USD, limit_source: 'default', max_limit_micro_usd: 100 * USD, plan_includes: true, rate: { micro_usd_per_unit: 50, unit: 'second', provisional: true } });
  });

  test('a reservation that would exceed the limit is refused with the numbers', async () => {
    const org = await proOrg();
    await setLimit(org.orgId, 1000); // 20 runner-seconds
    ok(await reserve(org.orgId, 15));
    const refused = await reserve(org.orgId, 6);
    expect(refused).toMatchObject({
      ok: false,
      reason: 'spending_limit_reached',
      details: { limit_micro_usd: 1000, spent_micro_usd: 0, held_micro_usd: 750, credits_micro_usd: 0, available_micro_usd: 250, required_micro_usd: 300, period: MARCH, resets_at: '2027-04-01T00:00:00.000Z' },
    });
    if (!refused.ok) {
      expect(refused.message).toMatch(/could cost up to \$0\.0003/);
      expect(refused.message).toMatch(/Nothing was run/);
      expect(refusalError(refused)).toMatchObject({ status: 402, code: 'spending_limit_reached' });
    }
    expect((await reserve(org.orgId, 5)).ok).toBe(true); // exactly the remainder fits
    expect(await reserve(org.orgId, 1)).toMatchObject({ ok: false, reason: 'spending_limit_reached' });
  });

  test('a limit of zero switches managed execution off, credits or not', async () => {
    const org = await proOrg();
    await setLimit(org.orgId, 0);
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 10 * USD, expiresAt: null, reason: 'promo', now: T0 });
    const refused = await reserve(org.orgId, 1);
    expect(refused).toMatchObject({ ok: false, reason: 'spending_limit_zero' });
    if (!refused.ok) expect(refused.message).toMatch(/switched off for this workspace/);
  });

  test('settled spend counts against the limit; what a run did not use is released', async () => {
    const org = await proOrg();
    await setLimit(org.orgId, 1000);
    const r = ok(await reserve(org.orgId, 20));
    expect(await reserve(org.orgId, 1)).toMatchObject({ ok: false });
    await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 4_000, outcome: 'completed', now: T0 });
    expect(await spentInPeriod(org.orgId, 'parity', MARCH)).toBe(200);
    expect(await heldOpen(org.orgId, 'parity')).toBe(0);
    expect((await reserve(org.orgId, 16)).ok).toBe(true);
    expect(await reserve(org.orgId, 1)).toMatchObject({ ok: false });
  });

  test('the limit is per UTC month: spend in one month does not count in the next', async () => {
    const org = await proOrg();
    await setLimit(org.orgId, 1000);
    await run(org.orgId, 20, T0);
    expect(await reserve(org.orgId, 1, { now: T0 })).toMatchObject({ ok: false, reason: 'spending_limit_reached' });
    const april = Date.UTC(2027, 3, 1, 0, 0, 1);
    expect((await reserve(org.orgId, 20, { now: april })).ok).toBe(true);
  });

  describe('set by the customer', () => {
    const put = (who: Actor, body: unknown) => call('PUT', `/api/orgs/${who.orgId}/managed-usage/limit`, { cookie: who.cookie, body });

    test('an admin sets it; it is bounded by the plan; every change is recorded', async () => {
      const org = await proOrg();
      const set = await put(org, { limit_micro_usd: 20 * USD });
      expect(set.status).toBe(200);
      expect(set.body).toMatchObject({ limit_micro_usd: 20 * USD, limit_source: 'custom' });
      expect((await put(org, { limit_micro_usd: 101 * USD })).status).toBe(400);
      expect((await put(org, { limit_micro_usd: -1 })).status).toBe(400);
      expect((await put(org, { limit_micro_usd: 1.5 })).status).toBe(400);
      expect((await put(org, { limit_micro_usd: '5' })).status).toBe(400);
      expect((await put(org, { limit_micro_usd: 0 })).body).toMatchObject({ limit_micro_usd: 0, available_micro_usd: 0 });
      expect((await put(org, { limit_micro_usd: null })).body).toMatchObject({ limit_micro_usd: 5 * USD, limit_source: 'default' });
      const changes = await query<{ metadata: any; actor: string }>(`SELECT metadata, actor FROM x1991.usage_ledger WHERE org_id = $1 AND kind = 'limit_change' ORDER BY seq`, [org.orgId]);
      expect(changes.map((c) => [c.metadata.before_micro_usd, c.metadata.after_micro_usd])).toEqual([[null, 20 * USD], [20 * USD, 0], [0, null]]);
      expect(changes.every((c) => c.actor === org.userId)).toBe(true);
      expect((await auditActions(org.orgId)).filter((a) => a === 'usage.limit_changed')).toHaveLength(3);
    });

    test('members read it, only admins change it; Free cannot set one', async () => {
      const org = await proOrg('team');
      const member = await colleague(org);
      await setRoleOverride(org.orgId, member.userId, 'viewer');
      const viewer = { ...member, auth: await authOf(member.userId, org.orgId, 'org:member') };
      expect((await call('GET', `/api/orgs/${org.orgId}/managed-usage`, { cookie: viewer.cookie })).status).toBe(200);
      expect((await put(viewer, { limit_micro_usd: USD })).status).toBe(403);
      const free = await proOrg('free');
      const refused = await put(free, { limit_micro_usd: USD });
      expect(refused.status).toBe(402);
      expect(refused.body.error).toMatchObject({ code: 'plan_required', required_plan: 'pro', capability: 'managed_execution' });
      expect((await call('GET', `/api/orgs/${free.orgId}/managed-usage`, { cookie: free.cookie })).body).toMatchObject({ plan_includes: false, limit_micro_usd: 0, available_micro_usd: 0 });
    });

    test('a limit set on Team is bounded by Pro after a downgrade', async () => {
      const org = await proOrg('team');
      expect((await put(org, { limit_micro_usd: 400 * USD })).status).toBe(200);
      await setPlan(org.orgId, 'pro');
      const usage = await call('GET', `/api/orgs/${org.orgId}/managed-usage`, { cookie: (await actor({ user: org.userId, org: org.orgId })).cookie });
      expect(usage.body.limit_micro_usd).toBe(100 * USD);
    });

    test('lowering the limit below what is already spent refuses new runs and leaves history alone', async () => {
      const org = await proOrg();
      await run(org.orgId, 100, Date.now());
      expect((await put(org, { limit_micro_usd: 1000 })).status).toBe(200);
      const refused = await reserveUsage({ orgId: org.orgId, product: 'parity', meter: 'runner_second', subjectId: unique('mrun_'), maxUnits: 1 });
      expect(refused).toMatchObject({ ok: false, reason: 'spending_limit_reached', details: { available_micro_usd: 0, spent_micro_usd: 5000 } });
    });
  });
});

describe('atomic reservations under concurrency', () => {
  test('40 concurrent reservations on separate connections cannot hold more than the limit', async () => {
    if ((await getDb()).driver !== 'pg') {
      // The embedded database has one connection: there is nothing concurrent to prove on it.
      console.warn('skipped: needs PARITY_TEST_DATABASE_URL (real PostgreSQL)');
      return;
    }
    const org = await proOrg();
    const limit = 10_000; // room for exactly 10 reservations of 20 runner-seconds
    await setLimit(org.orgId, limit);
    const attempts = await Promise.all(Array.from({ length: 40 }, () => reserve(org.orgId, 20)));
    const granted = attempts.filter((a) => a.ok);
    const refused = attempts.filter((a) => !a.ok);
    expect(granted).toHaveLength(10);
    expect(refused).toHaveLength(30);
    expect(refused.every((r) => !r.ok && r.reason === 'spending_limit_reached')).toBe(true);
    expect(await heldOpen(org.orgId, 'parity')).toBe(limit);
    const ledger = await query<{ n: number; held: number }>(`SELECT COUNT(*)::int AS n, SUM(held_micro_usd)::bigint AS held FROM x1991.usage_ledger WHERE org_id = $1 AND kind = 'reservation'`, [org.orgId]);
    expect(ledger[0]).toEqual({ n: 10, held: limit });
    expect(await verifyOpenReservations()).toEqual([]);
  });

  test('the race is real: the reservations ran in several database sessions at once', async () => {
    const db = await getDb();
    if (db.driver !== 'pg') return;
    const org = await proOrg();
    await setLimit(org.orgId, 10_000);
    // Hold the account lock from a separate session, start the reservations, and watch them
    // queue on that lock in pg_stat_activity before letting them go.
    const pg = (await import('pg')).default;
    const blocker = new pg.Client({ connectionString: process.env.PARITY_TEST_DATABASE_URL });
    await blocker.connect();
    try {
      await blocker.query('BEGIN');
      await blocker.query(`INSERT INTO x1991.usage_accounts (org_id, product, hard_limit_micro_usd, created_at, updated_at) VALUES ($1, 'parity', 10000, 0, 0) ON CONFLICT (org_id, product) DO NOTHING`, [org.orgId]);
      await blocker.query(`SELECT 1 FROM x1991.usage_accounts WHERE org_id = $1 AND product = 'parity' FOR UPDATE`, [org.orgId]);
      const pending = Array.from({ length: 12 }, () => reserve(org.orgId, 120)); // 6,000 µ$ each: exactly one fits under 10,000
      let waiting = 0;
      for (let i = 0; i < 100 && waiting < 2; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
        const rows = await blocker.query(`SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND application_name = 'parity-web' AND datname = current_database()`);
        waiting = rows.rows[0].n;
      }
      // More than one session is blocked on the same row lock: genuinely concurrent transactions.
      expect(waiting).toBeGreaterThanOrEqual(2);
      await blocker.query('COMMIT');
      const results = await Promise.all(pending);
      expect(results.filter((r) => r.ok)).toHaveLength(1);
      expect(await heldOpen(org.orgId, 'parity')).toBe(6_000);
    } finally {
      await blocker.query('ROLLBACK').catch(() => {});
      await blocker.end();
    }
  });

  test('concurrent reservations, credits included: holds never exceed credits + limit', async () => {
    const org = await proOrg();
    await setLimit(org.orgId, 3_000);
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 2_000, expiresAt: null, reason: 'promo', now: T0 - 1 });
    const attempts = await Promise.all(Array.from({ length: 25 }, () => reserve(org.orgId, 10))); // 500 µ$ each
    expect(attempts.filter((a) => a.ok)).toHaveLength(10);
    expect(await heldOpen(org.orgId, 'parity')).toBe(5_000);
  });

  test('concurrent settlements and reservations keep the books exact', async () => {
    const org = await proOrg();
    await setLimit(org.orgId, 10_000);
    const first = (await Promise.all(Array.from({ length: 10 }, () => reserve(org.orgId, 20)))).map(ok);
    // Settle all ten at 5 s each (250 µ$) while 30 more reservations race for the released headroom.
    const [settled, more] = await Promise.all([
      Promise.all(first.map((r) => settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 5_000, outcome: 'completed', now: T0 }))),
      Promise.all(Array.from({ length: 30 }, () => reserve(org.orgId, 20))),
    ]);
    expect(settled.every((s) => !s.duplicate && s.entry.billable_micro_usd === 250)).toBe(true);
    const spent = await spentInPeriod(org.orgId, 'parity', MARCH);
    const held = await heldOpen(org.orgId, 'parity');
    expect(spent).toBe(2_500);
    expect(spent + held).toBeLessThanOrEqual(10_000);
    // Whatever the interleaving, at most 7 more 1,000 µ$ holds fit beside 2,500 spent.
    expect(more.filter((m) => m.ok).length).toBeLessThanOrEqual(7);
    expect(held).toBe(more.filter((m) => m.ok).length * 1_000);
    expect(await verifyOpenReservations()).toEqual([]);
  });

  test('the same run reserved twice, at once, gets one reservation', async () => {
    const org = await proOrg();
    const subjectId = unique('mrun_');
    const both = (await Promise.all(Array.from({ length: 8 }, () => reserve(org.orgId, 20, { subjectId })))).map(ok);
    expect(new Set(both.map((b) => b.reservation.id)).size).toBe(1);
    expect(both.filter((b) => !b.duplicate)).toHaveLength(1);
    expect(await heldOpen(org.orgId, 'parity')).toBe(1_000);
  });
});

describe('settlement', () => {
  test('bills execution time only: queue time is recorded and never billed', async () => {
    const org = await proOrg();
    const quick = ok(await reserve(org.orgId, 900));
    const slow = ok(await reserve(org.orgId, 900));
    const a = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: quick.reservation.id, queuedAt: T0, startedAt: T0 + 100, endedAt: T0 + 100 + 42_000, outcome: 'completed', now: T0 });
    // The same execution after ten minutes in the queue costs exactly the same.
    const b = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: slow.reservation.id, queuedAt: T0, startedAt: T0 + 600_000, endedAt: T0 + 600_000 + 42_000, outcome: 'completed', now: T0 });
    expect(a.entry).toMatchObject({ units: 42, measured_units: 42, amount_micro_usd: 2_100, billable_micro_usd: 2_100, credit_micro_usd: 0 });
    expect(b.entry).toMatchObject({ units: 42, amount_micro_usd: 2_100, billable_micro_usd: 2_100 });
    expect(a.entry.metadata).toMatchObject({ queue_ms: 100, execution_ms: 42_000 });
    expect(b.entry.metadata).toMatchObject({ queue_ms: 600_000, execution_ms: 42_000 });
    expect(b.entry.reason).toMatch(/600 s queued is not billed/);
  });

  test('a run that never started costs nothing, however long it queued', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 900));
    const s = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, queuedAt: T0, startedAt: null, endedAt: T0 + 3_600_000, outcome: 'cancelled', now: T0 });
    expect(s.entry).toMatchObject({ kind: 'settlement', units: 0, amount_micro_usd: 0, billable_micro_usd: 0 });
    expect(s.entry.metadata).toMatchObject({ waived: 'never_started', queue_ms: 3_600_000, execution_ms: 0 });
    expect(s.entry.reason).toMatch(/never started/);
  });

  test('per-second, rounded up: 1 ms is one second, 61.001 s is 62', async () => {
    const org = await proOrg();
    for (const [ms, units] of [[1, 1], [1_000, 1], [61_001, 62], [0, 0]] as const) {
      const r = ok(await reserve(org.orgId, 900));
      const s = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + ms, outcome: 'completed', now: T0 });
      expect(s.entry.units, `${ms} ms`).toBe(units);
      expect(s.entry.amount_micro_usd).toBe(units * RATE);
    }
  });

  test('idempotent: the same run settled twice — or ten times at once — bills once', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 900));
    const input = { orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 30_000, outcome: 'completed' as const, now: T0 };
    const first = await settleUsage(input);
    const again = await settleUsage(input);
    expect(first.duplicate).toBe(false);
    expect(again.duplicate).toBe(true);
    expect(again.entry.id).toBe(first.entry.id);
    // A retry that reports a different duration does not rewrite the bill either.
    const different = await settleUsage({ ...input, endedAt: T0 + 300_000 });
    expect(different).toMatchObject({ duplicate: true, entry: { id: first.entry.id, units: 30 } });
    const r2 = ok(await reserve(org.orgId, 900));
    const racing = await Promise.all(Array.from({ length: 10 }, () => settleUsage({ ...input, reservationId: r2.reservation.id })));
    expect(racing.filter((s) => !s.duplicate)).toHaveLength(1);
    expect(new Set(racing.map((s) => s.entry.id)).size).toBe(1);
    expect(await spentInPeriod(org.orgId, 'parity', MARCH)).toBe(2 * 30 * RATE);
    expect(await query(`SELECT 1 FROM x1991.usage_ledger WHERE org_id = $1 AND kind = 'settlement'`, [org.orgId])).toHaveLength(2);
  });

  test('the database itself refuses a second closing entry for a reservation', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 900));
    await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 1_000, outcome: 'completed', now: T0 });
    await expect(
      exec(
        `INSERT INTO x1991.usage_ledger (id, org_id, product, kind, period, reservation_id, created_at) VALUES ('ule_forged', $1, 'parity', 'release', '2027-03', $2, 0)`,
        [org.orgId, r.reservation.id],
      ),
    ).rejects.toMatchObject({ code: '23505' });
  });

  test('a failure attributable to us settles at zero and says why', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 900));
    const s = await settleUsage({
      orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 120_000, outcome: 'failed',
      failure: { attributableTo: 'platform', reason: 'executor lost its network connection' }, now: T0,
    });
    expect(s.entry).toMatchObject({ units: 0, measured_units: 120, amount_micro_usd: 0, billable_micro_usd: 0, credit_micro_usd: 0 });
    expect(s.entry.reason).toBe('Not billed: the run failed for a reason attributable to us (executor lost its network connection).');
    expect(s.entry.metadata).toMatchObject({ waived: 'platform_failure', waived_units: 120, failure_reason: 'executor lost its network connection' });
    expect(await spentInPeriod(org.orgId, 'parity', MARCH)).toBe(0);
    expect(await heldOpen(org.orgId, 'parity')).toBe(0);
  });

  test('a failure on the customer’s side is billed for the time used, and says so', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 900));
    const s = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 20_000, outcome: 'failed', failure: { attributableTo: 'customer', reason: 'candidate API refused the connection' }, now: T0 });
    expect(s.entry).toMatchObject({ units: 20, billable_micro_usd: 1_000 });
    expect(s.entry.reason).toMatch(/customer's side \(candidate API refused the connection\)/);
  });

  test('a failed run with no stated cause is not silently treated as ours or theirs: it is billed and marked unspecified', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 900));
    const s = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 2_000, outcome: 'failed', now: T0 });
    expect(s.entry.units).toBe(2);
    expect(s.entry.metadata.failure_reason).toBe('unspecified');
  });

  test('a run is never billed beyond its reservation: the overrun is recorded, not charged', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 60));
    const s = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 95_000, outcome: 'completed', now: T0 });
    expect(s.entry).toMatchObject({ units: 60, measured_units: 95, amount_micro_usd: 3_000 });
    expect(s.entry.metadata.unbilled_units).toBe(35);
    expect(s.entry.reason).toMatch(/reserved maximum of 60 s/);
  });

  test('the rate is the one in force when the run was reserved', async () => {
    const meter = unique('meter_');
    registerUsageProduct('testlab', {
      access: async () => ({ allowed: true }),
      limits: async () => ({ defaultLimitMicroUsd: 10 * USD, maxLimitMicroUsd: 10 * USD, maxUnitsPerReservation: 1000 }),
      enabled: () => true,
    });
    try {
      await setRate({ product: 'testlab', meter, unit: 'second', rateMicroUsd: 100, effectiveFrom: T0 - 10_000, now: T0 });
      const before = await reserveUsage({ orgId: 'org_rate', product: 'testlab', meter, subjectId: 'a', maxUnits: 10, now: T0 });
      await setRate({ product: 'testlab', meter, unit: 'second', rateMicroUsd: 300, effectiveFrom: T0 + 1_000, now: T0 });
      await expect(setRate({ product: 'testlab', meter, unit: 'second', rateMicroUsd: 1, effectiveFrom: T0, now: T0 })).rejects.toThrow(/after the newest/);
      const after = await reserveUsage({ orgId: 'org_rate', product: 'testlab', meter, subjectId: 'b', maxUnits: 10, now: T0 + 2_000 });
      const settle = (id: string) => settleUsage({ orgId: 'org_rate', product: 'testlab', reservationId: id, startedAt: T0, endedAt: T0 + 10_000, outcome: 'completed', now: T0 + 5_000 });
      expect((await settle(ok(before).reservation.id)).entry.amount_micro_usd).toBe(1_000);
      expect((await settle(ok(after).reservation.id)).entry.amount_micro_usd).toBe(3_000);
      // Rates are history, not settings.
      await expect(exec('UPDATE x1991.usage_rates SET rate_micro_usd = 1 WHERE product = $1 AND meter = $2', ['testlab', meter])).rejects.toThrow(/append-only/);
      await expect(exec('DELETE FROM x1991.usage_rates WHERE product = $1 AND meter = $2', ['testlab', meter])).rejects.toThrow(/append-only/);
    } finally {
      registerUsageProduct('testlab', null);
    }
  });

  test('a reservation nobody ever settles is released by the sweep at no charge', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 60));
    expect(await releaseExpiredReservations(T0 + 60_000 + 14 * 60_000)).toBe(0); // still inside the grace period
    expect(await releaseExpiredReservations(T0 + 60_000 + 16 * 60_000)).toBe(1);
    expect(await heldOpen(org.orgId, 'parity')).toBe(0);
    const closing = await query<{ kind: string; reason: string; billable_micro_usd: number }>(`SELECT kind, reason, billable_micro_usd FROM x1991.usage_ledger WHERE reservation_id = $1`, [r.reservation.id]);
    expect(closing).toEqual([{ kind: 'release', reason: expect.stringMatching(/attributable to us/), billable_micro_usd: 0 }]);
    // A late settlement after the release bills nothing.
    const late = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 60_000, outcome: 'completed', now: T0 + 20 * 60_000 });
    expect(late).toMatchObject({ duplicate: true, entry: { kind: 'release' } });
    expect(await releaseExpiredReservations(T0 + 10 * 3_600_000)).toBe(0);
  });

  test('releasing an unused reservation is idempotent; an unknown or foreign reservation is a 404', async () => {
    const org = await proOrg();
    const other = await proOrg();
    const r = ok(await reserve(org.orgId, 60));
    const first = await releaseUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, reason: 'cancelled before start', now: T0 });
    expect((await releaseUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, reason: 'again', now: T0 })).entry.id).toBe(first.entry.id);
    const r2 = ok(await reserve(org.orgId, 60));
    await expect(settleUsage({ orgId: other.orgId, product: 'parity', reservationId: r2.reservation.id, startedAt: T0, endedAt: T0 + 1, outcome: 'completed' })).rejects.toMatchObject({ status: 404 });
    await expect(settleUsage({ orgId: org.orgId, product: 'parity', reservationId: 'res_nope', startedAt: T0, endedAt: T0 + 1, outcome: 'completed' })).rejects.toMatchObject({ status: 404 });
    expect(await heldOpen(org.orgId, 'parity')).toBe(60 * RATE);
  });
});

describe('promotional credits', () => {
  const DAY = 86_400_000;

  test('credits are consumed before billable spend', async () => {
    const org = await proOrg();
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 1_500, expiresAt: null, reason: 'launch promo', now: T0 - 1 });
    const first = await run(org.orgId, 20); // 1,000: all credit
    const second = await run(org.orgId, 20); // 1,000: 500 credit, 500 billable
    const third = await run(org.orgId, 20); // 1,000: all billable
    expect([first, second, third].map((s) => [s.entry.amount_micro_usd, s.entry.credit_micro_usd, s.entry.billable_micro_usd])).toEqual([[1_000, 1_000, 0], [1_000, 500, 500], [1_000, 0, 1_000]]);
    expect(await spentInPeriod(org.orgId, 'parity', MARCH)).toBe(1_500);
    expect((await creditBalances(org.orgId, 'parity'))[0]).toMatchObject({ amount_micro_usd: 1_500, remaining_micro_usd: 0 });
  });

  test('credits extend what can be reserved beyond the hard limit, and not a micro-dollar further', async () => {
    const org = await proOrg();
    await setLimit(org.orgId, 1_000);
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 500, expiresAt: null, reason: 'promo', now: T0 - 1 });
    expect((await reserve(org.orgId, 30)).ok).toBe(true); // 1,500 = credits + limit
    expect(await reserve(org.orgId, 1)).toMatchObject({ ok: false, details: { credits_micro_usd: 500, available_micro_usd: 0 } });
  });

  test('consumption order: the credit that expires soonest first, never-expiring last, older first among equals', async () => {
    const org = await proOrg();
    const grant = (amount: number, expiresAt: number | null, reason: string, at: number) => grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: amount, expiresAt, reason, now: at });
    const never = await grant(1_000, null, 'never expires', T0 - 5_000);
    const late = await grant(1_000, T0 + 60 * DAY, 'expires late', T0 - 4_000);
    const soonA = await grant(1_000, T0 + 10 * DAY, 'expires soon, older', T0 - 3_000);
    const soonB = await grant(1_000, T0 + 10 * DAY, 'expires soon, newer', T0 - 2_000);
    expect((await creditBalances(org.orgId, 'parity')).map((c) => c.id)).toEqual([soonA.id, soonB.id, late.id, never.id]);
    const s = await run(org.orgId, 50); // 2,500
    expect(s.credits).toEqual([{ creditId: soonA.id, microUsd: 1_000 }, { creditId: soonB.id, microUsd: 1_000 }, { creditId: late.id, microUsd: 500 }]);
    expect(s.entry).toMatchObject({ credit_micro_usd: 2_500, billable_micro_usd: 0 });
    expect((await creditBalances(org.orgId, 'parity')).map((c) => c.remaining_micro_usd)).toEqual([0, 0, 500, 1_000]);
  });

  test('an expired credit pays for nothing and extends nothing', async () => {
    const org = await proOrg();
    await setLimit(org.orgId, 1_000);
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 5_000, expiresAt: T0 + DAY, reason: 'short promo', now: T0 - 1 });
    const later = T0 + 2 * DAY;
    expect(await reserve(org.orgId, 21, { now: later })).toMatchObject({ ok: false, details: { credits_micro_usd: 0 } });
    const s = await run(org.orgId, 20, later);
    expect(s.entry).toMatchObject({ credit_micro_usd: 0, billable_micro_usd: 1_000 });
    await expect(grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 1, expiresAt: T0 - 1, reason: 'x', now: T0 })).rejects.toThrow(/future/);
  });

  test('a credit that was valid when the run was reserved pays for it even if it expires mid-run', async () => {
    const org = await proOrg();
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 5_000, expiresAt: T0 + 60_000, reason: 'promo', now: T0 - 1 });
    const r = ok(await reserve(org.orgId, 900, { now: T0 }));
    const s = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 80_000, outcome: 'completed', now: T0 + 120_000 });
    expect(s.entry).toMatchObject({ amount_micro_usd: 4_000, credit_micro_usd: 4_000, billable_micro_usd: 0 });
  });

  test('a credit granted after a run was reserved does not pay for that run', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 900, { now: T0 }));
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 5_000, expiresAt: null, reason: 'late', now: T0 + 1_000 });
    const s = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 10_000, outcome: 'completed', now: T0 + 20_000 });
    expect(s.entry).toMatchObject({ credit_micro_usd: 0, billable_micro_usd: 500 });
  });

  test('a waived run consumes no credit', async () => {
    const org = await proOrg();
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 5_000, expiresAt: null, reason: 'promo', now: T0 - 1 });
    const r = ok(await reserve(org.orgId, 900));
    await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 50_000, outcome: 'failed', failure: { attributableTo: 'platform', reason: 'deploy in progress' }, now: T0 });
    expect((await creditBalances(org.orgId, 'parity'))[0]!.remaining_micro_usd).toBe(5_000);
  });

  test('voiding a credit is a new entry that takes back what is left; the grant is untouched', async () => {
    const org = await proOrg();
    const credit = await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 3_000, expiresAt: null, reason: 'granted by mistake', now: T0 - 1 });
    await run(org.orgId, 20); // uses 1,000
    const voided = await voidCredit({ orgId: org.orgId, product: 'parity', creditId: credit.id, reason: 'granted to the wrong workspace', now: T0 });
    expect(voided).toMatchObject({ kind: 'credit_void', amount_micro_usd: 2_000, credit_id: credit.id });
    expect((await creditBalances(org.orgId, 'parity'))[0]).toMatchObject({ amount_micro_usd: 3_000, remaining_micro_usd: 0 });
    expect(await voidCredit({ orgId: org.orgId, product: 'parity', creditId: credit.id, reason: 'again', now: T0 })).toBeNull();
    const s = await run(org.orgId, 20);
    expect(s.entry).toMatchObject({ credit_micro_usd: 0, billable_micro_usd: 1_000 });
  });

  test('credits belong to one workspace and one product', async () => {
    const a = await proOrg();
    const b = await proOrg();
    await grantCredit({ orgId: a.orgId, product: 'parity', amountMicroUsd: 5_000, expiresAt: null, reason: 'promo', now: T0 - 1 });
    expect((await run(b.orgId, 20)).entry).toMatchObject({ credit_micro_usd: 0, billable_micro_usd: 1_000 });
    expect(await creditBalances(b.orgId, 'parity')).toEqual([]);
    await expect(grantCredit({ orgId: a.orgId, product: 'nonexistent', amountMicroUsd: 1, expiresAt: null, reason: 'x' })).rejects.toThrow(/No usage policy/);
  });
});

describe('append-only audit trail', () => {
  test('the ledger refuses UPDATE and DELETE; a correction is a new entry that names the old one', async () => {
    const org = await proOrg();
    const s = await run(org.orgId, 100); // 5,000
    await expect(exec('UPDATE x1991.usage_ledger SET billable_micro_usd = 0 WHERE id = $1', [s.entry.id])).rejects.toThrow(/append-only/);
    await expect(exec('DELETE FROM x1991.usage_ledger WHERE id = $1', [s.entry.id])).rejects.toThrow(/append-only/);

    const refund = await adjustUsage({ orgId: org.orgId, product: 'parity', correctsId: s.entry.id, billableDeltaMicroUsd: -2_000, reason: 'half the run was spent retrying our own timeout', actor: 'support', now: T0 });
    expect(refund).toMatchObject({ kind: 'adjustment', corrects_id: s.entry.id, billable_micro_usd: -2_000, period: MARCH });
    const original = await query<{ billable_micro_usd: number }>('SELECT billable_micro_usd FROM x1991.usage_ledger WHERE id = $1', [s.entry.id]);
    expect(original[0]!.billable_micro_usd).toBe(5_000);
    expect(await spentInPeriod(org.orgId, 'parity', MARCH)).toBe(3_000);
    // No more than was billed can come back, across all corrections of the entry.
    await expect(adjustUsage({ orgId: org.orgId, product: 'parity', correctsId: s.entry.id, billableDeltaMicroUsd: -3_001, reason: 'too much', now: T0 })).rejects.toThrow(/refund more/);
    await expect(adjustUsage({ orgId: org.orgId, product: 'parity', correctsId: s.entry.id, billableDeltaMicroUsd: -1, reason: ' ', now: T0 })).rejects.toThrow(/reason/);
    await expect(adjustUsage({ orgId: org.orgId, product: 'parity', correctsId: 'ule_nope', billableDeltaMicroUsd: -1, reason: 'x', now: T0 })).rejects.toMatchObject({ status: 404 });
  });

  test('the module contains no UPDATE or DELETE of the ledger or of rates', () => {
    const source = readFileSync(new URL('../src/server/usage-ledger.ts', import.meta.url), 'utf8');
    expect(source.match(/UPDATE\s+x1991\.usage_(ledger|rates)/gi)).toBeNull();
    expect(source.match(/DELETE\s+FROM\s+x1991\.usage_(ledger|rates)/gi)).toBeNull();
  });

  test('a settlement that does not add up cannot be written at all', async () => {
    const org = await proOrg();
    const insert = (units: number, amount: number, credit: number, billable: number) =>
      exec(
        `INSERT INTO x1991.usage_ledger (id, org_id, product, kind, period, reservation_id, units, rate_micro_usd, amount_micro_usd, credit_micro_usd, billable_micro_usd, created_at)
         VALUES ($1, $2, 'parity', 'settlement', '2027-03', $3, $4, 50, $5, $6, $7, 0)`,
        [unique('ule_'), org.orgId, unique('res_'), units, amount, credit, billable],
      );
    await expect(insert(10, 499, 0, 499)).rejects.toMatchObject({ code: '23514' }); // amount ≠ units × rate
    await expect(insert(10, 500, 100, 500)).rejects.toMatchObject({ code: '23514' }); // credit + billable ≠ amount
    await expect(insert(10, 500, 600, -100)).rejects.toMatchObject({ code: '23514' }); // negative billable
    expect(await insert(10, 500, 100, 400)).toBe(1);
  });
});

describe('per-run cost, readable by workspace members', () => {
  test('a member reads what a run cost and why; another workspace cannot', async () => {
    const org = await proOrg('team');
    const member = await colleague(org);
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 300, expiresAt: null, reason: 'promo', now: T0 - 1 });
    const r = ok(await reserve(org.orgId, 600, { subjectId: 'mrun_cost_1' }));
    const path = `/api/orgs/${org.orgId}/managed-usage/runs/mrun_cost_1`;
    const before = await call('GET', path, { cookie: member.cookie });
    expect(before.body).toMatchObject({ status: 'reserved', reserved_units: 600, reserved_micro_usd: 30_000, billed_units: 0, billable_micro_usd: 0, settled_at: null });

    const s = await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, queuedAt: T0 - 9_000, startedAt: T0, endedAt: T0 + 12_300, outcome: 'completed', now: T0 });
    await adjustUsage({ orgId: org.orgId, product: 'parity', correctsId: s.entry.id, billableDeltaMicroUsd: -50, reason: 'goodwill', now: T0 });
    const after = await call('GET', path, { cookie: member.cookie });
    expect(after.status).toBe(200);
    expect(after.body).toMatchObject({
      run_id: 'mrun_cost_1', status: 'settled', period: MARCH, rate_micro_usd: 50,
      billed_units: 13, measured_units: 13, execution_ms: 12_300, queue_ms: 9_000,
      amount_micro_usd: 650, credit_micro_usd: 300, billable_micro_usd: 350,
      corrections_micro_usd: -50, net_billable_micro_usd: 300, waived: null,
      explanation: 'Billed for 13 s of execution; 9 s queued is not billed.',
    });
    expect(after.body.corrections).toEqual([{ id: expect.any(String), micro_usd: -50, reason: 'goodwill', at: expect.any(String) }]);

    const outsider = await proOrg();
    expect((await call('GET', path, { cookie: outsider.cookie })).status).toBe(404);
    expect((await call('GET', `/api/orgs/${outsider.orgId}/managed-usage/runs/mrun_cost_1`, { cookie: outsider.cookie })).status).toBe(404);
    expect((await call('GET', `/api/orgs/${org.orgId}/managed-usage/runs/nope`, { cookie: member.cookie })).status).toBe(404);
    expect((await call('GET', path)).status).toBe(401);
  });

  test('a waived run shows zero and the reason', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 600, { subjectId: 'mrun_cost_2' }));
    await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: T0, endedAt: T0 + 30_000, outcome: 'failed', failure: { attributableTo: 'platform', reason: 'executor out of memory' }, now: T0 });
    const cost = await call('GET', `/api/orgs/${org.orgId}/managed-usage/runs/mrun_cost_2`, { cookie: org.cookie });
    expect(cost.body).toMatchObject({ status: 'settled', billed_units: 0, measured_units: 30, billable_micro_usd: 0, waived: 'platform_failure', explanation: expect.stringMatching(/attributable to us \(executor out of memory\)/) });
  });
});

describe('monthly consolidated statement', () => {
  test('one statement per workspace per month, computed from the ledger alone', async () => {
    const org = await proOrg();
    await setLimit(org.orgId, 100 * USD);
    await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 10_000, expiresAt: null, reason: 'promo', now: T0 - 1 });
    const runs = [];
    for (const seconds of [600, 900, 37, 1]) runs.push(await run(org.orgId, seconds)); // 1,538 s = 76,900 µ$
    const waived = ok(await reserve(org.orgId, 900));
    await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: waived.reservation.id, startedAt: T0, endedAt: T0 + 500_000, outcome: 'failed', failure: { attributableTo: 'platform', reason: 'ours' }, now: T0 });
    await adjustUsage({ orgId: org.orgId, product: 'parity', correctsId: runs[1]!.entry.id, billableDeltaMicroUsd: -1_905, reason: 'refund', now: T0 });
    ok(await reserve(org.orgId, 900)); // still running: not on the statement

    const statement = await computeStatement(org.orgId, MARCH, T0);
    expect(statement).toMatchObject({
      period: MARCH, status: 'open', currency: 'USD',
      usage_micro_usd: 76_900, credits_micro_usd: 10_000, adjustments_micro_usd: -1_905,
      total_micro_usd: 64_995, payable_cents: 6, rounding_micro_usd: -4_995,
      settlements: 5, waived: 1,
    });
    expect(statement.lines).toEqual([
      { product: 'parity', meter: 'runner_second', kind: 'usage', description: 'runner_second: 1538 × $0.00005', units: 1_538, rate_micro_usd: 50, amount_micro_usd: 76_900, entries: 5 },
      { product: 'parity', meter: null, kind: 'credits', description: 'Promotional credits applied', units: 0, rate_micro_usd: 0, amount_micro_usd: -10_000, entries: 5 },
      { product: 'parity', meter: null, kind: 'adjustment', description: 'Corrections', units: 0, rate_micro_usd: 0, amount_micro_usd: -1_905, entries: 1 },
    ]);
    // The lines add up to the total, exactly.
    expect(statement.lines.reduce((sum, l) => sum + l.amount_micro_usd, 0)).toBe(statement.total_micro_usd);
    // And the total is what counted against the limit.
    expect(await spentInPeriod(org.orgId, 'parity', MARCH)).toBe(statement.total_micro_usd);
  });

  test('rounding happens once, on the total: 3 runs of 0.33 cents are 1 cent, not 0 and not 3', async () => {
    const org = await proOrg();
    for (let i = 0; i < 3; i++) await run(org.orgId, 66); // 3,300 µ$ each: 0.33 cents
    const statement = await computeStatement(org.orgId, MARCH, T0);
    expect(statement.total_micro_usd).toBe(9_900);
    expect(statement.payable_cents).toBe(1);
    expect(statement.rounding_micro_usd).toBe(100);
    expect([3_300, 3_300, 3_300].map(microUsdToCents).reduce((a, b) => a + b, 0)).toBe(0); // per-line rounding would lose it all
  });

  test('a past month is closed and never changes: late entries land in the month they are recorded in', async () => {
    const org = await proOrg();
    const r = ok(await reserve(org.orgId, 900, { now: T0 }));
    await run(org.orgId, 100, T0);
    const march = await computeStatement(org.orgId, MARCH, Date.UTC(2027, 3, 2));
    expect(march).toMatchObject({ status: 'closed', total_micro_usd: 5_000 });
    // The run reserved in March is settled on 1 April, and a March run is corrected in April.
    const april = Date.UTC(2027, 3, 1, 0, 5);
    await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: r.reservation.id, startedAt: april - 60_000, endedAt: april, outcome: 'completed', now: april });
    const settled = await query<{ id: string }>(`SELECT id FROM x1991.usage_ledger WHERE org_id = $1 AND kind = 'settlement' AND period = $2`, [org.orgId, MARCH]);
    await adjustUsage({ orgId: org.orgId, product: 'parity', correctsId: settled[0]!.id, billableDeltaMicroUsd: -1_000, reason: 'late refund', now: april });
    expect(await computeStatement(org.orgId, MARCH, Date.UTC(2027, 3, 2))).toEqual(march);
    expect(await computeStatement(org.orgId, '2027-04', april)).toMatchObject({ status: 'open', usage_micro_usd: 3_000, adjustments_micro_usd: -1_000, total_micro_usd: 2_000 });
  });

  test('one statement consolidates every product the workspace used', async () => {
    const org = await proOrg();
    const meter = unique('meter_');
    registerUsageProduct('testlab', { access: async () => ({ allowed: true }), limits: async () => ({ defaultLimitMicroUsd: 10 * USD, maxLimitMicroUsd: 10 * USD, maxUnitsPerReservation: 1000 }), enabled: () => true });
    try {
      await setRate({ product: 'testlab', meter, unit: 'request', rateMicroUsd: 7, effectiveFrom: T0 - 1, now: T0 });
      await run(org.orgId, 10);
      const other = ok(await reserveUsage({ orgId: org.orgId, product: 'testlab', meter, subjectId: 'job-1', maxUnits: 100, now: T0 }));
      await settleUsage({ orgId: org.orgId, product: 'testlab', reservationId: other.reservation.id, startedAt: T0, endedAt: T0 + 100_000, outcome: 'completed', now: T0 });
      const statement = await computeStatement(org.orgId, MARCH, T0);
      expect(statement.lines.map((l) => [l.product, l.meter, l.amount_micro_usd])).toEqual([['parity', 'runner_second', 500], ['testlab', meter, 700]]);
      expect(statement.total_micro_usd).toBe(1_200);
      // The two products have separate limits and separate holds.
      expect(await spentInPeriod(org.orgId, 'parity', MARCH)).toBe(500);
      expect(await spentInPeriod(org.orgId, 'testlab', MARCH)).toBe(700);
    } finally {
      registerUsageProduct('testlab', null);
    }
  });

  test('members read the statement over HTTP; a negative total is not payable; a bad period is a 400', async () => {
    const org = await proOrg('team');
    const member = await colleague(org);
    const now = Date.now();
    const s = await run(org.orgId, 100, now);
    const period = periodOf(now);
    const ok200 = await call('GET', `/api/orgs/${org.orgId}/managed-usage/statements/${period}`, { cookie: member.cookie });
    expect(ok200.status).toBe(200);
    expect(ok200.body).toMatchObject({ period, status: 'open', total_micro_usd: 5_000, payable_cents: 1, periods: [period] });
    expect(ok200.body.org_id).toBeUndefined();
    await adjustUsage({ orgId: org.orgId, product: 'parity', correctsId: s.entry.id, billableDeltaMicroUsd: -5_000, reason: 'full refund', now });
    expect((await call('GET', `/api/orgs/${org.orgId}/managed-usage/statements/${period}`, { cookie: member.cookie })).body).toMatchObject({ total_micro_usd: 0, payable_cents: 0 });
    for (const bad of ['2027-13', '27-03', 'latest', '2027-3']) expect((await call('GET', `/api/orgs/${org.orgId}/managed-usage/statements/${bad}`, { cookie: member.cookie })).status, bad).toBe(400);
    const empty = await call('GET', `/api/orgs/${org.orgId}/managed-usage/statements/2020-01`, { cookie: member.cookie });
    expect(empty.body).toMatchObject({ status: 'closed', lines: [], total_micro_usd: 0, payable_cents: 0 });
  });
});

describe('independent of Stripe; no live billing', () => {
  test('the ledger module imports no billing code and names no provider', () => {
    const source = readFileSync(new URL('../src/server/usage-ledger.ts', import.meta.url), 'utf8');
    const imports = [...source.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
    expect(imports.filter((i) => /billing|stripe/i.test(i!))).toEqual([]);
    const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    expect(code).not.toMatch(/stripe|billing_customers|x1991\.subscriptions s ON .*provider/i);
  });

  test('billing code does not write to the ledger: the dependency runs one way only', () => {
    for (const file of ['../src/server/billing.ts', '../src/server/adapters/billing/index.ts', '../src/server/adapters/billing/stripe.ts']) {
      const source = readFileSync(new URL(file, import.meta.url), 'utf8');
      expect(source, file).not.toMatch(/usage-ledger|usage_ledger|usage_accounts|usage_rates/);
    }
  });

  test('a full month of metering works with billing switched off, and calls no provider', async () => {
    process.env.BILLING_PROVIDER = 'none';
    const calls: string[] = [];
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      calls.push(String(input));
      throw new Error('no network in this test');
    }) as typeof fetch;
    try {
      const org = await proOrg();
      await grantCredit({ orgId: org.orgId, product: 'parity', amountMicroUsd: 1_000, expiresAt: null, reason: 'promo', now: T0 - 1 });
      await run(org.orgId, 300);
      const statement = await computeStatement(org.orgId, MARCH, T0);
      expect(statement).toMatchObject({ usage_micro_usd: 15_000, credits_micro_usd: 1_000, total_micro_usd: 14_000, payable_cents: 1 });
      expect((await call('GET', `/api/orgs/${org.orgId}/managed-usage`, { cookie: org.cookie })).status).toBe(200);
    } finally {
      globalThis.fetch = realFetch;
    }
    expect(calls).toEqual([]);
  });

  test('the ledger is the same whether live billing is allowed or not: that gate is not consulted', async () => {
    const a = await proOrg();
    const first = await run(a.orgId, 77);
    process.env.PARITY_ALLOW_LIVE_BILLING = '1';
    const b = await proOrg();
    const second = await run(b.orgId, 77);
    expect([second.entry.units, second.entry.amount_micro_usd, second.entry.billable_micro_usd]).toEqual([first.entry.units, first.entry.amount_micro_usd, first.entry.billable_micro_usd]);
  });
});

describe('housekeeping', () => {
  test('the working set of open reservations always matches the ledger', async () => {
    const org = await proOrg();
    const a = ok(await reserve(org.orgId, 60));
    const b = ok(await reserve(org.orgId, 60));
    ok(await reserve(org.orgId, 60));
    await settleUsage({ orgId: org.orgId, product: 'parity', reservationId: a.reservation.id, startedAt: T0, endedAt: T0 + 5_000, outcome: 'completed', now: T0 });
    await releaseUsage({ orgId: org.orgId, product: 'parity', reservationId: b.reservation.id, reason: 'cancelled', now: T0 });
    expect(await verifyOpenReservations()).toEqual([]);
    expect(await heldOpen(org.orgId, 'parity')).toBe(3_000);
    // Tamper with the working set: the check sees it.
    await exec('DELETE FROM x1991.usage_open_reservations WHERE org_id = $1', [org.orgId]);
    expect((await verifyOpenReservations()).map((p) => p.problem)).toEqual(['open in the ledger, missing from the working set']);
  });

  test('the cron tick releases lost reservations', async () => {
    const org = await proOrg();
    ok(await reserveUsage({ orgId: org.orgId, product: 'parity', meter: 'runner_second', subjectId: 'lost', maxUnits: 1, now: Date.now() - 3_600_000 }));
    process.env.CRON_SECRET = 'cron-secret-value';
    const cron = await call('POST', '/api/internal/cron', { origin: null, headers: { authorization: 'Bearer cron-secret-value' } });
    expect(cron.status).toBe(200);
    expect(cron.body.usage).toEqual({ reservations_released: 1 });
    expect(await heldOpen(org.orgId, 'parity')).toBe(0);
  });

  test('the usage tables are locked away like the rest of the schema: row level security on, no policies', async () => {
    const tables = await query<{ relname: string; relrowsecurity: boolean }>(
      `SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'x1991' AND c.relkind = 'r' AND c.relname LIKE 'usage_%' ORDER BY 1`,
    );
    expect(tables).toEqual([
      { relname: 'usage_accounts', relrowsecurity: true },
      { relname: 'usage_ledger', relrowsecurity: true },
      { relname: 'usage_open_reservations', relrowsecurity: true },
      { relname: 'usage_rates', relrowsecurity: true },
    ]);
    expect(await query(`SELECT 1 FROM pg_policies WHERE schemaname = 'x1991' AND tablename LIKE 'usage_%'`)).toEqual([]);
  });
});
