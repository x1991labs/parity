/**
 * Usage accounting for metered work, on the shared `x1991` ledger tables
 * (supabase/migrations/20261128200000_x1991_usage_ledger.sql).
 *
 * Product-agnostic: every function takes a `product` and a `meter`. Parity
 * managed execution is `('parity', 'runner_second')`; the other x1991 products
 * register their own policy (who may spend, how much) with
 * `registerUsageProduct` and reuse everything else.
 *
 * NOTHING HERE KNOWS ABOUT STRIPE. This module imports no billing adapter and
 * a test pins that. A billing adapter may later read `computeStatement`; the
 * ledger never reads from a provider. No money moves because of this module.
 *
 * Money is integer micro-dollars (1 USD = 1,000,000 µ$). The three rounding
 * rules, each pinned by a test:
 *
 *   R1  time → units      a run is billed for whole runner-seconds, rounded UP:
 *                         units = ceil(execution milliseconds / 1000). 0 ms is 0.
 *   R2  units → money     amount = units × rate, both integers: exact, no rounding.
 *   R3  money → cents     only a statement is expressed in cents, once, on its
 *                         total: half a cent or more rounds up, less rounds down.
 *                         Lines are never rounded, so rounding cannot accumulate.
 *
 * What is billed:
 *
 *   - Execution time only, from execution start to execution end. Time spent
 *     queued is recorded and never billed.
 *   - Never more than the reservation: a run that outlives its estimated
 *     maximum is our failure to stop it, and the excess is recorded unbilled.
 *   - Never above the hard limit. Admission keeps holds within credits + what
 *     is left of the limit, but the pool a hold counted on can shrink before
 *     the run ends (a credit is voided, another run uses it up, the limit is
 *     lower). So the limit is enforced again where the bill is written: a
 *     settlement bills at most what the limit in force at that moment leaves
 *     in its month, in whole units; the rest of the run is measured, recorded
 *     and not billed, and the settlement says so. A correction that adds a
 *     charge is bound in the same way. The cost of the difference is ours.
 *   - The limit cannot be lowered beneath what runs in progress have reserved
 *     against it. Otherwise lowering it mid-run would be a way not to pay for
 *     a run that was admitted in good faith. Credits are counted towards those
 *     reservations as a settlement would use them: for a run, only a credit
 *     that was usable when that run was reserved (`heldBeyondCredits`).
 *   - Nothing for a run that failed for a reason attributable to us; the
 *     settlement says why.
 *   - Promotional credits first (the one that expires soonest first, then the
 *     oldest), and only then the customer.
 *
 * Atomicity: a reservation locks the `(organisation, product)` account row,
 * then reads spend, holds and credits and writes its hold inside the same
 * transaction. Two reservations for one account therefore never see the same
 * headroom, however many connections race.
 *
 * Periods are UTC calendar months. An entry belongs to the month in which it
 * is RECORDED, so nothing is ever added to a past month and a past month's
 * statement never changes.
 */
import { z } from 'zod';
import type {
  ManagedUsageResponse,
  RunCostResponse,
  UsageStatementResponse,
  UsageCreditDto,
  UsageStatementLineDto,
} from '../lib/api-types.ts';
import { requireOrg, type AuthContext } from './access.ts';
import { actorOf, recordAudit } from './audit.ts';
import { exec, jsonb, maybeOne, one, query, tx } from './db.ts';
import { PLAN_DEFINITIONS, can, managedLimitsFor, planOf, planRequired, requiredPlanFor } from './entitlements.ts';
import { HttpError, badRequest, notFound } from './errors.ts';
import { managedExecutionEnabled } from './gates.ts';
import { parse } from './http.ts';
import { randomBytes } from 'node:crypto';

export const MICRO_USD_PER_USD = 1_000_000;
export const MICRO_USD_PER_CENT = 10_000;

/** Parity's meter for managed execution. */
export const PARITY_PRODUCT = 'parity';
export const RUNNER_SECOND = 'runner_second';

/** After its estimated maximum, a reservation stays open this long before the sweep releases it. */
export const RESERVATION_GRACE_MS = 15 * 60 * 1000;

const newLedgerId = (prefix: 'ule' | 'res' | 'crd'): string => `${prefix}_${randomBytes(10).toString('hex')}`;

// ---- pure arithmetic -----------------------------------------------------------------------

/** UTC month of a timestamp, `YYYY-MM`. */
export const periodOf = (ms: number): string => new Date(ms).toISOString().slice(0, 7);

/** First millisecond after the period. */
export function periodEnd(period: string): number {
  const [year, month] = period.split('-').map(Number) as [number, number];
  return Date.UTC(year, month, 1);
}
export function periodStart(period: string): number {
  const [year, month] = period.split('-').map(Number) as [number, number];
  return Date.UTC(year, month - 1, 1);
}

function assertAmount(value: number, what: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${what} must be a non-negative integer`);
}

/** R1. Whole runner-seconds for an execution of `ms` milliseconds, rounded up. */
export function billableUnits(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.ceil(ms / 1000);
}

/** R2. Exact: integer units × integer micro-dollars. Throws rather than lose precision. */
export function costMicroUsd(units: number, rateMicroUsd: number): number {
  assertAmount(units, 'units');
  assertAmount(rateMicroUsd, 'rate');
  const amount = units * rateMicroUsd;
  if (!Number.isSafeInteger(amount)) throw new Error('amount exceeds the exact integer range');
  return amount;
}

/** R3. Micro-dollars → whole cents, half up. Negative totals are not payable. */
export function microUsdToCents(microUsd: number): number {
  if (!Number.isSafeInteger(microUsd)) throw new Error('amount must be an integer');
  if (microUsd <= 0) return 0;
  return Math.floor((microUsd + MICRO_USD_PER_CENT / 2) / MICRO_USD_PER_CENT);
}

/** `$1.234567` — display only; never parsed back. */
export function formatMicroUsd(microUsd: number): string {
  const sign = microUsd < 0 ? '-' : '';
  const abs = Math.abs(microUsd);
  const whole = Math.floor(abs / MICRO_USD_PER_USD);
  const fraction = String(abs % MICRO_USD_PER_USD).padStart(6, '0').replace(/0{1,4}$/, '');
  return `${sign}$${whole}.${fraction}`;
}

// ---- product policy --------------------------------------------------------------------------

/** What a product decides: who may spend on a meter and within which bounds. */
export interface UsagePolicy {
  /** null = may spend; otherwise why not (a plan that excludes it). */
  access(orgId: string): Promise<{ allowed: true } | { allowed: false; message: string; requiredPlan?: string; currentPlan?: string }>;
  limits(orgId: string): Promise<{ defaultLimitMicroUsd: number; maxLimitMicroUsd: number; maxUnitsPerReservation: number }>;
  /** The deployment-wide switch for this product's metered work. */
  enabled(): boolean;
}

async function parityPlan(orgId: string): Promise<string> {
  const row = await maybeOne<{ plan: string }>(
    `SELECT COALESCE(s.plan, 'free') AS plan FROM x1991.organizations o
       LEFT JOIN x1991.subscriptions s ON s.org_id = o.id AND s.product = 'parity'
      WHERE o.id = $1 AND o.deleted_at IS NULL`,
    [orgId],
  );
  return row?.plan ?? 'free';
}

const PARITY_POLICY: UsagePolicy = {
  async access(orgId) {
    const plan = planOf(await parityPlan(orgId));
    if (can(plan, 'managed_execution')) return { allowed: true };
    const required = requiredPlanFor('managed_execution');
    return {
      allowed: false,
      message: `Managed execution is not part of the ${PLAN_DEFINITIONS[plan].name} plan. It needs ${PLAN_DEFINITIONS[required].name} or higher.`,
      requiredPlan: required,
      currentPlan: plan,
    };
  },
  async limits(orgId) {
    const limits = managedLimitsFor(await parityPlan(orgId));
    return { defaultLimitMicroUsd: limits.default_spend_limit_micro_usd, maxLimitMicroUsd: limits.max_spend_limit_micro_usd, maxUnitsPerReservation: limits.max_run_seconds };
  },
  enabled: () => managedExecutionEnabled(process.env),
};

const policies = new Map<string, UsagePolicy>([[PARITY_PRODUCT, PARITY_POLICY]]);

/** Another x1991 product (or a test) plugs its own rules in here. */
export function registerUsageProduct(product: string, policy: UsagePolicy | null): void {
  if (product === PARITY_PRODUCT) throw new Error('The parity policy is fixed in code');
  if (policy) policies.set(product, policy);
  else policies.delete(product);
}

function policyFor(product: string): UsagePolicy {
  const policy = policies.get(product);
  if (!policy) throw new Error(`No usage policy is registered for product "${product}"`);
  return policy;
}

// ---- rows ------------------------------------------------------------------------------------

export type LedgerKind = 'reservation' | 'settlement' | 'release' | 'credit_grant' | 'credit_applied' | 'credit_void' | 'adjustment' | 'limit_change';

export interface LedgerEntry {
  seq: number;
  id: string;
  org_id: string;
  product: string;
  meter: string | null;
  kind: LedgerKind;
  period: string;
  reservation_id: string | null;
  subject_type: string | null;
  subject_id: string | null;
  units: number;
  measured_units: number;
  rate_micro_usd: number;
  held_micro_usd: number;
  amount_micro_usd: number;
  credit_micro_usd: number;
  billable_micro_usd: number;
  credit_id: string | null;
  expires_at: number | null;
  corrects_id: string | null;
  reason: string;
  metadata: Record<string, unknown>;
  actor: string | null;
  created_at: number;
}

type EntryInput = Partial<Omit<LedgerEntry, 'seq'>> & Pick<LedgerEntry, 'id' | 'org_id' | 'product' | 'kind' | 'created_at'>;

/** The only INSERT into the ledger. There is no UPDATE and no DELETE anywhere in this module. */
async function append(entry: EntryInput): Promise<LedgerEntry> {
  return one<LedgerEntry>(
    `INSERT INTO x1991.usage_ledger (id, org_id, product, meter, kind, period, reservation_id, subject_type, subject_id, units,
                                      measured_units, rate_micro_usd, held_micro_usd, amount_micro_usd, credit_micro_usd,
                                      billable_micro_usd, credit_id, expires_at, corrects_id, reason, metadata, actor, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21::jsonb, $22, $23)
     RETURNING *`,
    [
      entry.id, entry.org_id, entry.product, entry.meter ?? null, entry.kind, entry.period ?? periodOf(entry.created_at),
      entry.reservation_id ?? null, entry.subject_type ?? null, entry.subject_id ?? null, entry.units ?? 0,
      entry.measured_units ?? 0, entry.rate_micro_usd ?? 0, entry.held_micro_usd ?? 0, entry.amount_micro_usd ?? 0,
      entry.credit_micro_usd ?? 0, entry.billable_micro_usd ?? 0, entry.credit_id ?? null, entry.expires_at ?? null,
      entry.corrects_id ?? null, (entry.reason ?? '').slice(0, 500), jsonb(entry.metadata ?? {}), entry.actor ?? null, entry.created_at,
    ],
  );
}

interface AccountRow {
  org_id: string;
  product: string;
  hard_limit_micro_usd: number | null;
}

/** Creates the account row if needed and locks it until the transaction ends. Call inside `tx`. */
async function lockAccount(orgId: string, product: string, now: number): Promise<AccountRow> {
  await exec(
    `INSERT INTO x1991.usage_accounts (org_id, product, hard_limit_micro_usd, created_at, updated_at) VALUES ($1, $2, NULL, $3, $3)
     ON CONFLICT (org_id, product) DO NOTHING`,
    [orgId, product, now],
  );
  return one<AccountRow>('SELECT org_id, product, hard_limit_micro_usd FROM x1991.usage_accounts WHERE org_id = $1 AND product = $2 FOR UPDATE', [orgId, product]);
}

// ---- rates -------------------------------------------------------------------------------------

export interface Rate {
  product: string;
  meter: string;
  unit: string;
  rate_micro_usd: number;
  effective_from: number;
  note: string;
}

/** The rate in force at `now`: the newest row that has taken effect. */
export async function currentRate(product: string, meter: string, now = Date.now()): Promise<Rate> {
  const row = await maybeOne<Rate>(
    `SELECT product, meter, unit, rate_micro_usd, effective_from, note FROM x1991.usage_rates
      WHERE product = $1 AND meter = $2 AND effective_from <= $3 ORDER BY effective_from DESC LIMIT 1`,
    [product, meter, now],
  );
  if (!row) throw new Error(`No rate is configured for ${product}/${meter}`);
  return row;
}

/** Adds a rate. Rates are never edited: a change is a new row with a later `effectiveFrom`. */
export async function setRate(input: { product: string; meter: string; unit: string; rateMicroUsd: number; effectiveFrom: number; note?: string; actor?: string; now?: number }): Promise<Rate> {
  assertAmount(input.rateMicroUsd, 'rate');
  const latest = await maybeOne<{ effective_from: number }>(
    'SELECT effective_from FROM x1991.usage_rates WHERE product = $1 AND meter = $2 ORDER BY effective_from DESC LIMIT 1',
    [input.product, input.meter],
  );
  if (latest && input.effectiveFrom <= latest.effective_from) throw new Error('A new rate must take effect after the newest existing rate');
  await exec(
    `INSERT INTO x1991.usage_rates (product, meter, unit, rate_micro_usd, effective_from, note, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [input.product, input.meter, input.unit, input.rateMicroUsd, input.effectiveFrom, input.note ?? '', input.actor ?? null, input.now ?? Date.now()],
  );
  return currentRate(input.product, input.meter, input.effectiveFrom);
}

// ---- balances (always inside the account lock when they decide something) ---------------------------

const sumOf = async (sql: string, params: (string | number)[]): Promise<number> => (await one<{ n: number }>(sql, params)).n;

/** Billable micro-dollars recorded in the period: settlements plus corrections. */
export function spentInPeriod(orgId: string, product: string, period: string): Promise<number> {
  return sumOf(
    `SELECT COALESCE(SUM(billable_micro_usd), 0)::bigint AS n FROM x1991.usage_ledger
      WHERE org_id = $1 AND product = $2 AND period = $3 AND kind IN ('settlement', 'adjustment')`,
    [orgId, product, period],
  );
}

export function heldOpen(orgId: string, product: string): Promise<number> {
  return sumOf('SELECT COALESCE(SUM(held_micro_usd), 0)::bigint AS n FROM x1991.usage_open_reservations WHERE org_id = $1 AND product = $2', [orgId, product]);
}

export interface CreditBalance {
  id: string;
  amount_micro_usd: number;
  remaining_micro_usd: number;
  expires_at: number | null;
  granted_at: number;
  reason: string;
  seq: number;
}

/**
 * Every credit of the account with what is left of it, in CONSUMPTION ORDER:
 * the one that expires soonest first, credits that never expire last, and the
 * older grant first among equals.
 */
export async function creditBalances(orgId: string, product: string): Promise<CreditBalance[]> {
  return query<CreditBalance>(
    `SELECT g.credit_id AS id, g.amount_micro_usd, g.expires_at, g.created_at AS granted_at, g.reason, g.seq,
            (g.amount_micro_usd - COALESCE((
               SELECT SUM(CASE WHEN u.kind = 'credit_applied' THEN u.credit_micro_usd ELSE u.amount_micro_usd END)
                 FROM x1991.usage_ledger u
                WHERE u.org_id = g.org_id AND u.product = g.product AND u.credit_id = g.credit_id AND u.kind IN ('credit_applied', 'credit_void')
            ), 0))::bigint AS remaining_micro_usd
       FROM x1991.usage_ledger g
      WHERE g.org_id = $1 AND g.product = $2 AND g.kind = 'credit_grant'
      ORDER BY g.expires_at ASC NULLS LAST, g.seq ASC`,
    [orgId, product],
  );
}

/** A credit can pay for work reserved at `at` when it had been granted and had not expired by then. */
const usableAt = (credit: CreditBalance, at: number): boolean =>
  credit.remaining_micro_usd > 0 && credit.granted_at <= at && (credit.expires_at === null || credit.expires_at > at);

export const creditsAvailable = (credits: CreditBalance[], at: number): number =>
  credits.filter((c) => usableAt(c, at)).reduce((sum, c) => sum + c.remaining_micro_usd, 0);

/** An open reservation, as the limit sees it: what it holds and when it was reserved. */
export interface OpenHold {
  held_micro_usd: number;
  created_at: number;
}

/**
 * The most that the open holds can still need from the hard limit, in whatever order their
 * runs finish: what they hold, less the credit that is certain to be spent on them.
 *
 * A settlement uses only the credits that were usable when its run was reserved, so a credit
 * counts for a hold by that rule and by no other: not because it is usable now (it may have
 * been granted since, and then it cannot pay), and still if it has expired since (it can).
 * Holds that can draw on a common credit stand together. Of the credits such a group can
 * use, only those that every hold in it can use are counted: whichever run settles first,
 * they go to that group and to nothing else that is open. A credit that only some of the
 * group can use may be left over by a run that used up a common one instead, so it is not
 * counted. Where this is not exact it is too high, never too low. It speaks for the holds
 * that are open now: a run reserved afterwards can still use up an older credit first, which
 * is one of the cases the limit at settlement is there for.
 *
 * A credit is usable over one stretch of time, so in reservation order the holds a credit
 * can pay for are neighbours: a group is a run of neighbours, and what all of it can use is
 * what its first and its last hold can both use.
 */
export function heldBeyondCredits(holds: OpenHold[], credits: CreditBalance[]): number {
  const open = [...holds].sort((a, b) => a.created_at - b.created_at);
  const shared = (first: OpenHold, last: OpenHold): number =>
    credits.reduce((sum, credit) => (usableAt(credit, first.created_at) && usableAt(credit, last.created_at) ? sum + credit.remaining_micro_usd : sum), 0);
  let beyond = 0;
  for (let first = 0; first < open.length; ) {
    let last = first;
    let held = open[first]!.held_micro_usd;
    while (last + 1 < open.length && shared(open[last]!, open[last + 1]!) > 0) {
      last += 1;
      held += open[last]!.held_micro_usd;
    }
    beyond += Math.max(0, held - shared(open[first]!, open[last]!));
    first = last + 1;
  }
  return beyond;
}

function effectiveLimit(account: AccountRow | undefined, limits: { defaultLimitMicroUsd: number; maxLimitMicroUsd: number }): { limit: number; source: 'default' | 'custom' } {
  const custom = account?.hard_limit_micro_usd;
  if (custom === null || custom === undefined) return { limit: Math.min(limits.defaultLimitMicroUsd, limits.maxLimitMicroUsd), source: 'default' };
  // After a downgrade the plan's maximum bounds a limit that was set on a higher plan.
  return { limit: Math.min(custom, limits.maxLimitMicroUsd), source: 'custom' };
}

// ---- reservations ----------------------------------------------------------------------------------

export type RefusalReason =
  | 'managed_execution_disabled'
  | 'plan_excluded'
  | 'spending_limit_zero'
  | 'spending_limit_reached'
  | 'invalid_estimate';

export interface ReservationDetails {
  limit_micro_usd: number;
  spent_micro_usd: number;
  held_micro_usd: number;
  credits_micro_usd: number;
  /** What a new reservation could still hold. */
  available_micro_usd: number;
  required_micro_usd: number;
  period: string;
  resets_at: string;
}

export type ReserveResult =
  | { ok: true; duplicate: boolean; reservation: LedgerEntry; maxUnits: number; heldMicroUsd: number; rateMicroUsd: number }
  | { ok: false; reason: RefusalReason; message: string; details?: ReservationDetails; requiredPlan?: string; currentPlan?: string };

export interface ReserveInput {
  orgId: string;
  product: string;
  meter: string;
  /** What will be metered. One reservation per subject: asking again returns the first. */
  subjectType?: string;
  subjectId: string;
  /** Estimated maximum units (runner-seconds). Default and upper bound: the plan's longest run. */
  maxUnits?: number;
  actor?: string;
  now?: number;
}

const refusal = (reason: RefusalReason, message: string, extra: Partial<Extract<ReserveResult, { ok: false }>> = {}): ReserveResult => ({ ok: false, reason, message, ...extra });

/**
 * Holds the estimated maximum cost of a piece of work before it starts, or
 * says why not. The decision and the hold are one transaction under the
 * account lock: N concurrent calls can never hold more than
 * credits + what is left of the hard limit.
 *
 * Order of refusals: the deployment switch, then the plan (Free is refused
 * whatever its limit or credits), then a limit of zero (managed execution
 * off for this workspace), then headroom.
 */
export async function reserveUsage(input: ReserveInput): Promise<ReserveResult> {
  const now = input.now ?? Date.now();
  const policy = policyFor(input.product);
  if (!policy.enabled()) {
    return refusal('managed_execution_disabled', 'Managed execution is not available on this service yet. Nothing was run and nothing was charged.');
  }
  const access = await policy.access(input.orgId);
  if (!access.allowed) return refusal('plan_excluded', access.message, { requiredPlan: access.requiredPlan, currentPlan: access.currentPlan });
  const limits = await policy.limits(input.orgId);
  const subjectType = input.subjectType ?? 'run';

  return tx(async () => {
    const account = await lockAccount(input.orgId, input.product, now);
    const existing = await maybeOne<LedgerEntry>(
      `SELECT * FROM x1991.usage_ledger WHERE org_id = $1 AND product = $2 AND subject_type = $3 AND subject_id = $4 AND kind = 'reservation'`,
      [input.orgId, input.product, subjectType, input.subjectId],
    );
    if (existing) {
      return { ok: true, duplicate: true, reservation: existing, maxUnits: Number(existing.metadata.max_units ?? 0), heldMicroUsd: existing.held_micro_usd, rateMicroUsd: existing.rate_micro_usd };
    }

    const requested = input.maxUnits ?? limits.maxUnitsPerReservation;
    if (!Number.isSafeInteger(requested) || requested <= 0) return refusal('invalid_estimate', 'The estimated maximum must be a positive whole number of units.');
    const maxUnits = Math.min(requested, limits.maxUnitsPerReservation);
    if (maxUnits <= 0) return refusal('invalid_estimate', 'This plan allows no execution time.');
    const rate = await currentRate(input.product, input.meter, now);
    const hold = costMicroUsd(maxUnits, rate.rate_micro_usd);

    const period = periodOf(now);
    const { limit } = effectiveLimit(account, limits);
    // One connection, one transaction: read in sequence, after the lock.
    const spent = await spentInPeriod(input.orgId, input.product, period);
    const held = await heldOpen(input.orgId, input.product);
    const credits = await creditBalances(input.orgId, input.product);
    const creditTotal = creditsAvailable(credits, now);
    const available = creditTotal + Math.max(0, limit - spent) - held;
    const details: ReservationDetails = {
      limit_micro_usd: limit,
      spent_micro_usd: spent,
      held_micro_usd: held,
      credits_micro_usd: creditTotal,
      available_micro_usd: Math.max(0, available),
      required_micro_usd: hold,
      period,
      resets_at: new Date(periodEnd(period)).toISOString(),
    };
    if (limit === 0) {
      return refusal('spending_limit_zero', 'Managed execution is switched off for this workspace: its monthly spending limit is $0. An admin can raise the limit in the workspace settings.', { details });
    }
    if (hold > available) {
      return refusal(
        'spending_limit_reached',
        `This run could cost up to ${formatMicroUsd(hold)}, and only ${formatMicroUsd(Math.max(0, available))} is left under the monthly spending limit of ${formatMicroUsd(limit)} ` +
          `(${formatMicroUsd(spent)} spent, ${formatMicroUsd(held)} held by runs in progress, ${formatMicroUsd(creditTotal)} in credits). ` +
          `Nothing was run. The limit resets at ${details.resets_at}; an admin can raise it.`,
        { details },
      );
    }

    const reservation = await append({
      id: newLedgerId('res'),
      org_id: input.orgId,
      product: input.product,
      meter: input.meter,
      kind: 'reservation',
      period,
      subject_type: subjectType,
      subject_id: input.subjectId,
      rate_micro_usd: rate.rate_micro_usd,
      held_micro_usd: hold,
      metadata: { max_units: maxUnits, requested_units: requested, limit_micro_usd: limit },
      actor: input.actor ?? null,
      created_at: now,
    });
    await exec(
      `INSERT INTO x1991.usage_open_reservations (reservation_id, org_id, product, held_micro_usd, expires_at, created_at) VALUES ($1, $2, $3, $4, $5, $6)`,
      [reservation.id, input.orgId, input.product, hold, now + maxUnits * 1000 + RESERVATION_GRACE_MS, now],
    );
    return { ok: true, duplicate: false, reservation, maxUnits, heldMicroUsd: hold, rateMicroUsd: rate.rate_micro_usd };
  });
}

/** The uniform HTTP form of a refusal, for the endpoint that will start managed runs. */
export function refusalError(result: Extract<ReserveResult, { ok: false }>): HttpError {
  if (result.reason === 'plan_excluded') {
    return planRequired((result.requiredPlan ?? 'pro') as 'pro', result.message, { capability: 'managed_execution', current_plan: result.currentPlan ?? 'free' });
  }
  if (result.reason === 'managed_execution_disabled') return new HttpError(503, result.reason, result.message);
  if (result.reason === 'invalid_estimate') return badRequest(result.message);
  return new HttpError(402, result.reason, result.message, { ...(result.details ?? {}) });
}

// ---- settlement ---------------------------------------------------------------------------------------

export interface SettleInput {
  orgId: string;
  product: string;
  reservationId: string;
  /** When the work entered the queue. Recorded; never billed. */
  queuedAt?: number | null;
  /** When execution began. null = it never started (only queue time passed). */
  startedAt: number | null;
  /** When execution ended. */
  endedAt: number | null;
  outcome: 'completed' | 'failed' | 'cancelled';
  /**
   * For a failed run: whose failure it was. `platform` = attributable to us
   * (executor crash, our network, our deploy, our timeout handling) and never
   * billed. `customer` = the run did its work and the customer's side failed
   * (their API was down, their credentials were wrong): billed for the time used.
   */
  failure?: { attributableTo: 'platform' | 'customer'; reason: string } | null;
  actor?: string;
  now?: number;
}

export interface SettleResult {
  /** True when the reservation had already been closed: nothing was written and nothing was billed again. */
  duplicate: boolean;
  entry: LedgerEntry;
  /** Credit applications written with this settlement (empty on a duplicate). */
  credits: { creditId: string; microUsd: number }[];
}

async function loadReservation(orgId: string, product: string, reservationId: string): Promise<LedgerEntry> {
  const reservation = await maybeOne<LedgerEntry>(
    `SELECT * FROM x1991.usage_ledger WHERE id = $1 AND org_id = $2 AND product = $3 AND kind = 'reservation'`,
    [reservationId, orgId, product],
  );
  if (!reservation) throw notFound('No such reservation');
  return reservation;
}

const closingOf = (reservationId: string): Promise<LedgerEntry | undefined> =>
  maybeOne<LedgerEntry>(`SELECT * FROM x1991.usage_ledger WHERE reservation_id = $1 AND kind IN ('settlement', 'release')`, [reservationId]);

/**
 * Converts a reservation into what was actually used and gives the rest back.
 * Idempotent: the first call writes the settlement, every later call for the
 * same reservation returns that settlement and writes nothing.
 */
export async function settleUsage(input: SettleInput): Promise<SettleResult> {
  const now = input.now ?? Date.now();
  return tx(async () => {
    const account = await lockAccount(input.orgId, input.product, now);
    const reservation = await loadReservation(input.orgId, input.product, input.reservationId);
    const closed = await closingOf(reservation.id);
    if (closed) return { duplicate: true, entry: closed, credits: [] };

    const period = periodOf(now);
    const rate = reservation.rate_micro_usd;
    const maxUnits = Number(reservation.metadata.max_units ?? 0);
    const started = input.startedAt;
    const ended = input.endedAt ?? now;
    const executionMs = started === null ? 0 : Math.max(0, ended - started);
    const queueMs = input.queuedAt === null || input.queuedAt === undefined ? null : Math.max(0, (started ?? ended) - input.queuedAt);
    const measured = billableUnits(executionMs);

    let units = Math.min(measured, maxUnits);
    let reason = '';
    let usable: CreditBalance[] = [];
    const metadata: Record<string, unknown> = { outcome: input.outcome, execution_ms: executionMs, queue_ms: queueMs, started_at: started, ended_at: started === null ? null : ended };
    if (started === null) {
      units = 0;
      reason = 'Not billed: the run never started executing. Time spent queued is not billed.';
      metadata.waived = 'never_started';
    } else if (input.outcome === 'failed' && input.failure?.attributableTo === 'platform') {
      units = 0;
      reason = `Not billed: the run failed for a reason attributable to us (${input.failure.reason.slice(0, 300)}).`;
      metadata.waived = 'platform_failure';
      metadata.failure_reason = input.failure.reason.slice(0, 300);
      metadata.waived_units = Math.min(measured, maxUnits);
    } else {
      if (measured > maxUnits) {
        reason = `Billed for the reserved maximum of ${maxUnits} s; the run executed for ${measured} s and the excess is not billed.`;
        metadata.unbilled_units = measured - maxUnits;
      }
      if (units > 0 && rate > 0) {
        // Credits first, in consumption order; only what was usable when the run was reserved.
        usable = (await creditBalances(input.orgId, input.product)).filter((credit) => usableAt(credit, reservation.created_at));
        const creditTotal = usable.reduce((sum, credit) => sum + credit.remaining_micro_usd, 0);
        // The hard limit, where the bill is written. Read after the account lock, like a
        // reservation: two settlements for one account never see the same room.
        const { limit } = effectiveLimit(account, await policyFor(input.product).limits(input.orgId));
        const spentBefore = await spentInPeriod(input.orgId, input.product, period);
        // Whole units only, rounded down: a part of a unit the limit cannot pay for is not billed.
        const payable = Math.floor((creditTotal + Math.max(0, limit - spentBefore)) / rate);
        if (units > payable) {
          const cover = creditTotal > 0 ? `Credits and the monthly spending limit of ${formatMicroUsd(limit)} leave` : `The monthly spending limit of ${formatMicroUsd(limit)} leaves`;
          reason = `${reason ? `${reason} ` : ''}${cover} room for ${payable} s of this run; the other ${units - payable} s are not billed.`;
          metadata.limit_unbilled_units = units - payable;
          metadata.limit_micro_usd = limit;
          metadata.spent_before_micro_usd = spentBefore;
          units = payable;
        }
      }
      if (input.outcome === 'failed') {
        metadata.failure_reason = (input.failure?.reason ?? 'unspecified').slice(0, 300);
        reason = `${reason ? `${reason} ` : ''}The run failed on the customer's side (${String(metadata.failure_reason)}); the execution time used is billed.`;
      }
    }

    if (!reason) reason = `Billed for ${units} s of execution${queueMs ? `; ${Math.round(queueMs / 1000)} s queued is not billed` : ''}.`;
    const amount = costMicroUsd(units, rate);
    const applied: { creditId: string; microUsd: number }[] = [];
    let unpaid = amount;
    for (const credit of usable) {
      if (unpaid === 0) break;
      const part = Math.min(unpaid, credit.remaining_micro_usd);
      applied.push({ creditId: credit.id, microUsd: part });
      unpaid -= part;
    }
    const entry = await append({
      id: newLedgerId('ule'),
      org_id: input.orgId,
      product: input.product,
      meter: reservation.meter,
      kind: 'settlement',
      period,
      reservation_id: reservation.id,
      subject_type: reservation.subject_type,
      subject_id: reservation.subject_id,
      units,
      measured_units: measured,
      rate_micro_usd: rate,
      amount_micro_usd: amount,
      credit_micro_usd: amount - unpaid,
      billable_micro_usd: unpaid,
      reason,
      metadata: { ...metadata, released_micro_usd: reservation.held_micro_usd - amount },
      actor: input.actor ?? null,
      created_at: now,
    });
    for (const part of applied) {
      await append({
        id: newLedgerId('ule'),
        org_id: input.orgId,
        product: input.product,
        meter: reservation.meter,
        kind: 'credit_applied',
        period,
        reservation_id: reservation.id,
        subject_type: reservation.subject_type,
        subject_id: reservation.subject_id,
        credit_micro_usd: part.microUsd,
        credit_id: part.creditId,
        created_at: now,
      });
    }
    await exec('DELETE FROM x1991.usage_open_reservations WHERE reservation_id = $1', [reservation.id]);
    return { duplicate: false, entry, credits: applied };
  });
}

/** Closes a reservation with nothing used (cancelled before it ran, or lost). Idempotent like `settleUsage`. */
export async function releaseUsage(input: { orgId: string; product: string; reservationId: string; reason: string; actor?: string; now?: number }): Promise<SettleResult> {
  const now = input.now ?? Date.now();
  return tx(async () => {
    await lockAccount(input.orgId, input.product, now);
    const reservation = await loadReservation(input.orgId, input.product, input.reservationId);
    const closed = await closingOf(reservation.id);
    if (closed) return { duplicate: true, entry: closed, credits: [] };
    const entry = await append({
      id: newLedgerId('ule'),
      org_id: input.orgId,
      product: input.product,
      meter: reservation.meter,
      kind: 'release',
      reservation_id: reservation.id,
      subject_type: reservation.subject_type,
      subject_id: reservation.subject_id,
      rate_micro_usd: reservation.rate_micro_usd,
      reason: input.reason,
      metadata: { released_micro_usd: reservation.held_micro_usd },
      actor: input.actor ?? null,
      created_at: now,
    });
    await exec('DELETE FROM x1991.usage_open_reservations WHERE reservation_id = $1', [reservation.id]);
    return { duplicate: false, entry, credits: [] };
  });
}

/**
 * The sweep: a reservation still open after its estimated maximum plus the
 * grace period belongs to work we lost track of. That is our failure, so it
 * is released at zero. Returns how many were released.
 */
export async function releaseExpiredReservations(now = Date.now(), limit = 200): Promise<number> {
  const due = await query<{ reservation_id: string; org_id: string; product: string }>(
    'SELECT reservation_id, org_id, product FROM x1991.usage_open_reservations WHERE expires_at < $1 ORDER BY expires_at LIMIT $2',
    [now, limit],
  );
  let released = 0;
  for (const row of due) {
    const result = await releaseUsage({
      orgId: row.org_id,
      product: row.product,
      reservationId: row.reservation_id,
      reason: 'Not billed: the run was never reported as finished. Released by the sweep; attributable to us.',
      actor: 'sweep',
      now,
    });
    if (!result.duplicate) released++;
  }
  return released;
}

// ---- credits and corrections --------------------------------------------------------------------------

export interface GrantCreditInput {
  orgId: string;
  product: string;
  amountMicroUsd: number;
  /** null = never expires. */
  expiresAt: number | null;
  reason: string;
  actor?: string;
  now?: number;
}

/** Promotional compute credit. Consumed before any billable spend; see `creditBalances` for the order. */
export async function grantCredit(input: GrantCreditInput): Promise<LedgerEntry> {
  const now = input.now ?? Date.now();
  assertAmount(input.amountMicroUsd, 'credit amount');
  if (input.amountMicroUsd === 0) throw new Error('credit amount must be positive');
  if (input.expiresAt !== null && input.expiresAt <= now) throw new Error('a credit must expire in the future');
  policyFor(input.product);
  const id = newLedgerId('crd');
  return tx(async () => {
    await lockAccount(input.orgId, input.product, now);
    return append({ id, org_id: input.orgId, product: input.product, kind: 'credit_grant', credit_id: id, amount_micro_usd: input.amountMicroUsd, expires_at: input.expiresAt, reason: input.reason, actor: input.actor ?? null, created_at: now });
  });
}

/** Correction of a grant: takes back whatever is left of it. The grant itself is never edited. */
export async function voidCredit(input: { orgId: string; product: string; creditId: string; reason: string; actor?: string; now?: number }): Promise<LedgerEntry | null> {
  const now = input.now ?? Date.now();
  return tx(async () => {
    await lockAccount(input.orgId, input.product, now);
    const credit = (await creditBalances(input.orgId, input.product)).find((c) => c.id === input.creditId);
    if (!credit) throw notFound('No such credit');
    if (credit.remaining_micro_usd <= 0) return null;
    return append({ id: newLedgerId('ule'), org_id: input.orgId, product: input.product, kind: 'credit_void', credit_id: credit.id, amount_micro_usd: credit.remaining_micro_usd, reason: input.reason, actor: input.actor ?? null, created_at: now });
  });
}

/**
 * Corrects a settlement after the fact (a refund for a run we mishandled, or
 * a charge that was missed). The settlement stays as it was; the correction
 * is a new entry in the CURRENT period that names it.
 */
export async function adjustUsage(input: { orgId: string; product: string; correctsId: string; billableDeltaMicroUsd: number; reason: string; actor?: string; now?: number }): Promise<LedgerEntry> {
  const now = input.now ?? Date.now();
  if (!Number.isSafeInteger(input.billableDeltaMicroUsd) || input.billableDeltaMicroUsd === 0) throw new Error('a correction must be a non-zero integer amount');
  if (!input.reason.trim()) throw new Error('a correction needs a reason');
  return tx(async () => {
    const account = await lockAccount(input.orgId, input.product, now);
    const target = await maybeOne<LedgerEntry>(`SELECT * FROM x1991.usage_ledger WHERE id = $1 AND org_id = $2 AND product = $3 AND kind = 'settlement'`, [input.correctsId, input.orgId, input.product]);
    if (!target) throw notFound('No such settlement');
    const earlier = await sumOf(`SELECT COALESCE(SUM(billable_micro_usd), 0)::bigint AS n FROM x1991.usage_ledger WHERE corrects_id = $1 AND kind = 'adjustment'`, [target.id]);
    // A refund can give back at most what the customer was billed for that run.
    if (target.billable_micro_usd + earlier + input.billableDeltaMicroUsd < 0) throw new Error('a correction cannot refund more than was billed');
    if (input.billableDeltaMicroUsd > 0) {
      // A charge added afterwards is bound by the two rules that bound the settlement it corrects:
      // never more than was reserved for the run, and never above the limit of the month it lands in.
      const held = await sumOf(`SELECT COALESCE(SUM(held_micro_usd), 0)::bigint AS n FROM x1991.usage_ledger WHERE id = $1 AND kind = 'reservation'`, [target.reservation_id ?? '']);
      if (target.amount_micro_usd + earlier + input.billableDeltaMicroUsd > held) throw new Error('a correction cannot bill a run beyond its reservation');
      const { limit } = effectiveLimit(account, await policyFor(input.product).limits(input.orgId));
      const spent = await spentInPeriod(input.orgId, input.product, periodOf(now));
      if (spent + input.billableDeltaMicroUsd > limit) throw new Error('a correction cannot take the month above the spending limit');
    }
    return append({
      id: newLedgerId('ule'),
      org_id: input.orgId,
      product: input.product,
      meter: target.meter,
      kind: 'adjustment',
      reservation_id: target.reservation_id,
      subject_type: target.subject_type,
      subject_id: target.subject_id,
      amount_micro_usd: input.billableDeltaMicroUsd,
      billable_micro_usd: input.billableDeltaMicroUsd,
      corrects_id: target.id,
      reason: input.reason,
      actor: input.actor ?? null,
      created_at: now,
    });
  });
}

// ---- statements ---------------------------------------------------------------------------------------------

export interface StatementLine {
  product: string;
  meter: string | null;
  kind: 'usage' | 'credits' | 'adjustment';
  description: string;
  /** Usage lines: units billed at `rate_micro_usd`. */
  units: number;
  rate_micro_usd: number;
  /** Signed: credits and refunds are negative. */
  amount_micro_usd: number;
  entries: number;
}

export interface Statement {
  org_id: string;
  period: string;
  /** `open` while the period is the current month (entries can still arrive), `closed` after. */
  status: 'open' | 'closed';
  currency: 'USD';
  lines: StatementLine[];
  usage_micro_usd: number;
  credits_micro_usd: number;
  adjustments_micro_usd: number;
  /** usage − credits + adjustments. */
  total_micro_usd: number;
  /** R3: the total in whole cents, half up, never negative. */
  payable_cents: number;
  /** payable_cents × 10,000 − total (what rounding added or removed), when the total is positive. */
  rounding_micro_usd: number;
  /** Runs settled in the period, and those among them that were not billed at all. */
  settlements: number;
  waived: number;
}

/**
 * The consolidated statement of one workspace for one UTC month: every
 * product, one usage line per (product, meter, rate), one credits line and
 * one corrections line per product. Computed from the ledger alone — no
 * provider, no cache, no other table.
 */
export async function computeStatement(orgId: string, period: string, now = Date.now()): Promise<Statement> {
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw badRequest('period must look like YYYY-MM');
  const rows = await query<{ product: string; meter: string | null; kind: LedgerKind; rate_micro_usd: number; units: number; amount: number; credit: number; billable: number; entries: number; waived: number }>(
    `SELECT product, meter, kind, rate_micro_usd,
            COALESCE(SUM(units), 0)::bigint AS units,
            COALESCE(SUM(amount_micro_usd), 0)::bigint AS amount,
            COALESCE(SUM(credit_micro_usd), 0)::bigint AS credit,
            COALESCE(SUM(billable_micro_usd), 0)::bigint AS billable,
            COUNT(*)::int AS entries,
            COUNT(*) FILTER (WHERE kind = 'settlement' AND units = 0)::int AS waived
       FROM x1991.usage_ledger
      WHERE org_id = $1 AND period = $2 AND kind IN ('settlement', 'adjustment')
      GROUP BY product, meter, kind, rate_micro_usd
      ORDER BY product, meter NULLS LAST, kind DESC, rate_micro_usd`,
    [orgId, period],
  );
  const lines: StatementLine[] = [];
  let usage = 0;
  let credits = 0;
  let adjustments = 0;
  let settlements = 0;
  let waived = 0;
  const creditsByProduct = new Map<string, { amount: number; entries: number }>();
  const adjustmentsByProduct = new Map<string, { amount: number; entries: number }>();
  for (const row of rows) {
    if (row.kind === 'settlement') {
      settlements += row.entries;
      waived += row.waived;
      usage += row.amount;
      credits += row.credit;
      lines.push({ product: row.product, meter: row.meter, kind: 'usage', description: `${row.meter ?? 'usage'}: ${row.units} × ${formatMicroUsd(row.rate_micro_usd)}`, units: row.units, rate_micro_usd: row.rate_micro_usd, amount_micro_usd: row.amount, entries: row.entries });
      if (row.credit > 0) {
        const c = creditsByProduct.get(row.product) ?? { amount: 0, entries: 0 };
        creditsByProduct.set(row.product, { amount: c.amount + row.credit, entries: c.entries + row.entries });
      }
    } else {
      adjustments += row.billable;
      const a = adjustmentsByProduct.get(row.product) ?? { amount: 0, entries: 0 };
      adjustmentsByProduct.set(row.product, { amount: a.amount + row.billable, entries: a.entries + row.entries });
    }
  }
  for (const [product, c] of creditsByProduct) {
    lines.push({ product, meter: null, kind: 'credits', description: 'Promotional credits applied', units: 0, rate_micro_usd: 0, amount_micro_usd: -c.amount, entries: c.entries });
  }
  for (const [product, a] of adjustmentsByProduct) {
    lines.push({ product, meter: null, kind: 'adjustment', description: 'Corrections', units: 0, rate_micro_usd: 0, amount_micro_usd: a.amount, entries: a.entries });
  }
  const total = usage - credits + adjustments;
  const payable = microUsdToCents(total);
  return {
    org_id: orgId,
    period,
    status: period >= periodOf(now) ? 'open' : 'closed',
    currency: 'USD',
    lines,
    usage_micro_usd: usage,
    credits_micro_usd: credits,
    adjustments_micro_usd: adjustments,
    total_micro_usd: total,
    payable_cents: payable,
    rounding_micro_usd: total > 0 ? payable * MICRO_USD_PER_CENT - total : 0,
    settlements,
    waived,
  };
}

/** Periods in which the workspace has anything on a statement, newest first. */
export async function statementPeriods(orgId: string): Promise<string[]> {
  return (await query<{ period: string }>(`SELECT DISTINCT period FROM x1991.usage_ledger WHERE org_id = $1 AND kind IN ('settlement', 'adjustment') ORDER BY period DESC`, [orgId])).map((r) => r.period);
}

/**
 * Recomputes the working set from the ledger and compares. Any difference
 * means the two were written apart, which the code never does: an alert, not
 * a routine. Returns the reservations that disagree (empty = consistent).
 */
export async function verifyOpenReservations(): Promise<{ reservation_id: string; problem: string }[]> {
  return query<{ reservation_id: string; problem: string }>(
    `SELECT r.id AS reservation_id, 'open in the ledger, missing from the working set' AS problem
       FROM x1991.usage_ledger r
      WHERE r.kind = 'reservation'
        AND NOT EXISTS (SELECT 1 FROM x1991.usage_ledger c WHERE c.reservation_id = r.id AND c.kind IN ('settlement', 'release'))
        AND NOT EXISTS (SELECT 1 FROM x1991.usage_open_reservations o WHERE o.reservation_id = r.id AND o.held_micro_usd = r.held_micro_usd)
     UNION ALL
     SELECT o.reservation_id, 'in the working set, but closed or unknown in the ledger'
       FROM x1991.usage_open_reservations o
      WHERE NOT EXISTS (SELECT 1 FROM x1991.usage_ledger r WHERE r.id = o.reservation_id AND r.kind = 'reservation')
         OR EXISTS (SELECT 1 FROM x1991.usage_ledger c WHERE c.reservation_id = o.reservation_id AND c.kind IN ('settlement', 'release'))`,
  );
}

// ---- what a workspace member can read and an admin can set (Parity) ------------------------------------------

const iso = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** Managed execution spend of the caller's workspace. Any member. */
export async function getManagedUsage(auth: AuthContext, orgRef: string, now = Date.now()): Promise<ManagedUsageResponse> {
  const { org } = requireOrg(auth, orgRef, 'viewer');
  const plan = planOf(org);
  const limits = managedLimitsFor(plan);
  const period = periodOf(now);
  const [account, rate, spent, held, credits] = await Promise.all([
    maybeOne<AccountRow>('SELECT org_id, product, hard_limit_micro_usd FROM x1991.usage_accounts WHERE org_id = $1 AND product = $2', [org.id, PARITY_PRODUCT]),
    currentRate(PARITY_PRODUCT, RUNNER_SECOND, now),
    spentInPeriod(org.id, PARITY_PRODUCT, period),
    heldOpen(org.id, PARITY_PRODUCT),
    creditBalances(org.id, PARITY_PRODUCT),
  ]);
  const { limit, source } = effectiveLimit(account, { defaultLimitMicroUsd: limits.default_spend_limit_micro_usd, maxLimitMicroUsd: limits.max_spend_limit_micro_usd });
  const creditTotal = creditsAvailable(credits, now);
  const included = can(plan, 'managed_execution');
  return {
    product: PARITY_PRODUCT,
    meter: RUNNER_SECOND,
    // Both halves, separately: the deployment switch and the plan.
    service_enabled: managedExecutionEnabled(process.env),
    plan_includes: included,
    plan,
    rate: { micro_usd_per_unit: rate.rate_micro_usd, unit: rate.unit, provisional: /provisional/i.test(rate.note) },
    period,
    resets_at: new Date(periodEnd(period)).toISOString(),
    limit_micro_usd: included ? limit : 0,
    limit_source: source,
    max_limit_micro_usd: limits.max_spend_limit_micro_usd,
    spent_micro_usd: spent,
    held_micro_usd: held,
    credits_micro_usd: creditTotal,
    available_micro_usd: included && limit > 0 ? Math.max(0, creditTotal + Math.max(0, limit - spent) - held) : 0,
    max_run_seconds: limits.max_run_seconds,
    credits: credits.map(
      (c): UsageCreditDto => ({
        id: c.id,
        amount_micro_usd: c.amount_micro_usd,
        remaining_micro_usd: Math.max(0, c.remaining_micro_usd),
        expires_at: iso(c.expires_at),
        expired: c.expires_at !== null && c.expires_at <= now,
        granted_at: iso(c.granted_at)!,
        reason: c.reason,
      }),
    ),
  };
}

const limitSchema = z.object({
  /** Micro-dollars per UTC month. 0 switches managed execution off. null returns to the plan's default. */
  limit_micro_usd: z.union([z.number().int().min(0).max(Number.MAX_SAFE_INTEGER), z.null()]),
});

/** The customer's hard monthly spending limit. Admins only; bounded by the plan. */
export async function setSpendingLimit(auth: AuthContext, orgRef: string, body: unknown, ip: string | null = null, now = Date.now()): Promise<ManagedUsageResponse> {
  const { org } = requireOrg(auth, orgRef, 'admin');
  const input = parse(limitSchema, body);
  const plan = planOf(org);
  if (!can(plan, 'managed_execution')) {
    const required = requiredPlanFor('managed_execution');
    throw planRequired(required, `Managed execution is not part of the ${PLAN_DEFINITIONS[plan].name} plan.`, { capability: 'managed_execution', current_plan: plan });
  }
  const limits = managedLimitsFor(plan);
  if (input.limit_micro_usd !== null && input.limit_micro_usd > limits.max_spend_limit_micro_usd) {
    throw badRequest(`The highest monthly limit on the ${PLAN_DEFINITIONS[plan].name} plan is ${formatMicroUsd(limits.max_spend_limit_micro_usd)}.`, { max_limit_micro_usd: limits.max_spend_limit_micro_usd });
  }
  await tx(async () => {
    const account = await lockAccount(org.id, PARITY_PRODUCT, now);
    if (account.hard_limit_micro_usd === input.limit_micro_usd) return;
    const bounds = { defaultLimitMicroUsd: limits.default_spend_limit_micro_usd, maxLimitMicroUsd: limits.max_spend_limit_micro_usd };
    const before = effectiveLimit(account, bounds).limit;
    const after = effectiveLimit({ ...account, hard_limit_micro_usd: input.limit_micro_usd }, bounds).limit;
    if (after < before) {
      // Runs in progress were admitted against the limit as it was. A settlement never bills above
      // the limit in force when it is written, so a limit lowered beneath them would make them free.
      const open = await query<OpenHold>('SELECT held_micro_usd, created_at FROM x1991.usage_open_reservations WHERE org_id = $1 AND product = $2', [org.id, PARITY_PRODUCT]);
      const held = open.reduce((sum, hold) => sum + hold.held_micro_usd, 0);
      const spent = await spentInPeriod(org.id, PARITY_PRODUCT, periodOf(now));
      const balances = await creditBalances(org.id, PARITY_PRODUCT);
      // What only the limit can pay of the open holds, and so what credits are counted on for.
      const uncovered = heldBeyondCredits(open, balances);
      const credits = held - uncovered;
      if (uncovered > Math.max(0, after - spent)) {
        const lowest = Math.min(before, spent + uncovered);
        // True of most refusals, and not of one where a credit granted since can pay for a new run.
        const stopsNewRuns = creditsAvailable(balances, now) + Math.max(0, lowest - spent) - held <= 0;
        throw new HttpError(
          409,
          'limit_below_reserved',
          `Runs in progress have reserved up to ${formatMicroUsd(held)} against the current limit, so the limit cannot go below ${formatMicroUsd(lowest)} until they finish ` +
            `(${formatMicroUsd(spent)} spent this month, ${formatMicroUsd(credits)} in credits those runs can use). Nothing was changed.` +
            (stopsNewRuns ? ` A limit of ${formatMicroUsd(lowest)} already stops new runs.` : ''),
          { spent_micro_usd: spent, held_micro_usd: held, credits_micro_usd: credits, lowest_limit_micro_usd: lowest },
        );
      }
    }
    // Configuration, not history: the ledger entry below and the audit log keep every earlier value.
    await exec('UPDATE x1991.usage_accounts SET hard_limit_micro_usd = $3, updated_by = $4, updated_at = $5 WHERE org_id = $1 AND product = $2', [org.id, PARITY_PRODUCT, input.limit_micro_usd, auth.user.id, now]);
    const change = { before_micro_usd: account.hard_limit_micro_usd, after_micro_usd: input.limit_micro_usd };
    await append({ id: newLedgerId('ule'), org_id: org.id, product: PARITY_PRODUCT, meter: RUNNER_SECOND, kind: 'limit_change', metadata: change, actor: auth.user.id, created_at: now });
    await recordAudit({ orgId: org.id, actor: actorOf(auth), action: 'usage.limit_changed', targetType: 'usage_account', targetId: PARITY_PRODUCT, metadata: { product: PARITY_PRODUCT, ...change }, ip, at: now });
  });
  return getManagedUsage(auth, orgRef, now);
}

/** What one managed run cost, and why. Any member of the workspace; another workspace's run is a 404. */
export async function getRunCost(auth: AuthContext, orgRef: string, subjectId: string): Promise<RunCostResponse> {
  const { org } = requireOrg(auth, orgRef, 'viewer');
  const entries = await query<LedgerEntry>(
    `SELECT * FROM x1991.usage_ledger WHERE org_id = $1 AND product = $2 AND subject_type = 'run' AND subject_id = $3 ORDER BY seq`,
    [org.id, PARITY_PRODUCT, subjectId],
  );
  const reservation = entries.find((e) => e.kind === 'reservation');
  if (!reservation) throw notFound();
  const closing = entries.find((e) => e.kind === 'settlement' || e.kind === 'release');
  const adjustments = entries.filter((e) => e.kind === 'adjustment');
  const corrections = adjustments.reduce((sum, e) => sum + e.billable_micro_usd, 0);
  const meta = closing?.metadata ?? {};
  const num = (value: unknown): number | null => (typeof value === 'number' ? value : null);
  return {
    run_id: subjectId,
    product: PARITY_PRODUCT,
    meter: reservation.meter ?? RUNNER_SECOND,
    status: !closing ? 'reserved' : closing.kind === 'release' ? 'released' : 'settled',
    period: closing?.period ?? reservation.period,
    rate_micro_usd: reservation.rate_micro_usd,
    reserved_units: Number(reservation.metadata.max_units ?? 0),
    reserved_micro_usd: reservation.held_micro_usd,
    billed_units: closing?.units ?? 0,
    measured_units: closing?.measured_units ?? 0,
    execution_ms: num(meta.execution_ms),
    queue_ms: num(meta.queue_ms),
    amount_micro_usd: closing?.amount_micro_usd ?? 0,
    credit_micro_usd: closing?.credit_micro_usd ?? 0,
    billable_micro_usd: closing?.billable_micro_usd ?? 0,
    corrections_micro_usd: corrections,
    net_billable_micro_usd: (closing?.billable_micro_usd ?? 0) + corrections,
    waived: typeof meta.waived === 'string' ? (meta.waived as RunCostResponse['waived']) : null,
    explanation: closing?.reason ?? '',
    reserved_at: iso(reservation.created_at)!,
    settled_at: closing ? iso(closing.created_at) : null,
    corrections: adjustments.map((e) => ({ id: e.id, micro_usd: e.billable_micro_usd, reason: e.reason, at: iso(e.created_at)! })),
  };
}

/** The workspace's consolidated statement for a month. Any member. */
export async function getStatement(auth: AuthContext, orgRef: string, period: string, now = Date.now()): Promise<UsageStatementResponse> {
  const { org } = requireOrg(auth, orgRef, 'viewer');
  const statement = await computeStatement(org.id, period, now);
  const { org_id: _omit, ...rest } = statement;
  void _omit;
  return { ...rest, lines: statement.lines.map((line): UsageStatementLineDto => ({ ...line })), periods: await statementPeriods(org.id) };
}
