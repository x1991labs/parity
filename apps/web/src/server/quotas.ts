/**
 * Quotas and spending safeguards.
 *
 * Two layers, both enforced on the server and both counted in PostgreSQL
 * (`parity.usage_counters`, `parity.org_usage` — primary-key lookups only):
 *
 *   per organisation, plan-aware (entitlements.ts → `quotasFor`):
 *       runs per day and per month, stored artifact bytes (R2), stored
 *       scenarios (PostgreSQL rows), tokens per project, notification emails
 *       per day.
 *   whole deployment, last resort (env.ts → `config.safeguards`):
 *       a kill switch for ingestion, a daily ingest cap and a daily email cap.
 *
 * A refusal is always a structured `quota_exceeded` error carrying the limit,
 * the usage counted against it and the time the window resets, and the first
 * refusal of each quota per organisation per day is written to the audit log.
 *
 * Windows are UTC calendar days and months.
 */
import type { PlanId, QuotaId, UsageMeterDto, UsageResponse } from '../lib/api-types.ts';
import { requireOrg, type AuthContext } from './access.ts';
import { recordAudit, type AuditInput } from './audit.ts';
import { exec, maybeOne, one, outsideTx, query } from './db.ts';
import { limitsFor, planOf, quotasFor } from './entitlements.ts';
import { config } from './env.ts';
import { HttpError } from './errors.ts';

/** Counter scope of the whole deployment. */
export const GLOBAL_SCOPE = '*';

const DAY_MS = 24 * 60 * 60 * 1000;

export const dayPeriod = (now: number): string => `d:${new Date(now).toISOString().slice(0, 10)}`;
export const monthPeriod = (now: number): string => `m:${new Date(now).toISOString().slice(0, 7)}`;
/** Start of the next UTC day. */
export const nextDay = (now: number): number => Math.floor(now / DAY_MS) * DAY_MS + DAY_MS;
/** Start of the next UTC month. */
export function nextMonth(now: number): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
}

// ---- errors -------------------------------------------------------------------

export interface QuotaRefusal {
  quota: QuotaId;
  limit: number;
  used: number;
  /** null for quotas that do not reset with time. */
  resetsAt: number | null;
  scope: 'organization' | 'deployment';
  plan?: PlanId;
  now?: number;
}

const WHAT: Record<QuotaId, (limit: number) => string> = {
  runs_per_day: (n) => `the daily limit of ${n} run${n === 1 ? '' : 's'}`,
  runs_per_month: (n) => `the monthly limit of ${n} run${n === 1 ? '' : 's'}`,
  storage_bytes: (n) => `the artifact storage limit of ${formatBytes(n)}`,
  scenarios_stored: (n) => `the limit of ${n.toLocaleString('en-US')} stored scenarios`,
  tokens_per_project: (n) => `the limit of ${n} active token${n === 1 ? '' : 's'} per project`,
  emails_per_day: (n) => `the daily limit of ${n} notification email${n === 1 ? '' : 's'}`,
  global_ingest_per_day: () => 'the capacity of this service for today',
  global_emails_per_day: () => 'the email capacity of this service for today',
};

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${+(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${+(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${+(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/**
 * The uniform refusal. Organisation quotas are HTTP 402 (a higher plan raises
 * them); deployment-wide caps are 503 (nothing the caller can change).
 * `Retry-After` is set whenever the quota resets with time.
 */
export function quotaExceeded(refusal: QuotaRefusal): HttpError {
  const now = refusal.now ?? Date.now();
  const deployment = refusal.scope === 'deployment';
  const what = WHAT[refusal.quota](refusal.limit);
  const when = refusal.resetsAt === null ? '' : ` It resets at ${new Date(refusal.resetsAt).toISOString()}.`;
  const how =
    refusal.quota === 'storage_bytes' || refusal.quota === 'scenarios_stored'
      ? ' Delete old runs, shorten retention or upgrade the plan.'
      : refusal.quota === 'tokens_per_project'
        ? ' Revoke a token you no longer use.'
        : '';
  const message = deployment
    ? `This service is at capacity for now; the request was not processed.${when}`
    : `This organisation has reached ${what}.${when}${how}`;
  const headers: Record<string, string> =
    refusal.resetsAt === null ? {} : { 'Retry-After': String(Math.max(1, Math.ceil((refusal.resetsAt - now) / 1000))) };
  const error = new HttpError(
    deployment ? 503 : 402,
    'quota_exceeded',
    message,
    {
      quota: refusal.quota,
      // A deployment-wide safeguard says nothing about the deployment's size to a tenant.
      ...(deployment ? {} : { limit: refusal.limit, used: refusal.used }),
      resets_at: refusal.resetsAt === null ? null : new Date(refusal.resetsAt).toISOString(),
      scope: refusal.scope,
      ...(refusal.plan ? { current_plan: refusal.plan } : {}),
    },
    headers,
  );
  // For the log line and the operator's audit entry only; never serialised.
  Object.defineProperty(error, 'refusal', { value: { limit: refusal.limit, used: refusal.used }, enumerable: false });
  return error;
}

export const isQuotaError = (err: unknown): err is HttpError => err instanceof HttpError && err.code === 'quota_exceeded';

/** PARITY_INGEST_DISABLED=1. */
export function assertIngestEnabled(): void {
  if (!config.safeguards.ingestDisabled) return;
  throw new HttpError(
    503,
    'ingest_disabled',
    'Report ingestion is temporarily switched off on this service. Nothing was stored; the local report and the exit code of the run are unaffected.',
    {},
    { 'Retry-After': '3600' },
  );
}

// ---- counters -----------------------------------------------------------------

export async function counterValue(scope: string, metric: string, period: string): Promise<number> {
  const row = await maybeOne<{ value: number }>(
    'SELECT value FROM parity.usage_counters WHERE scope = $1 AND metric = $2 AND period = $3',
    [scope, metric, period],
  );
  return row?.value ?? 0;
}

export interface Reservation {
  ok: boolean;
  /** The counter after a successful reservation, or as it stands when refused. */
  value: number;
}

/**
 * Atomically adds `amount` to a counter unless that would exceed `limit`
 * (null = no limit). One statement, so concurrent requests cannot both take
 * the last unit. Joins the caller's transaction when there is one.
 */
export async function reserve(scope: string, metric: string, period: string, limit: number | null, amount = 1, now = Date.now()): Promise<Reservation> {
  if (limit !== null && amount > limit) return { ok: false, value: await counterValue(scope, metric, period) };
  const rows = await query<{ value: number }>(
    `INSERT INTO parity.usage_counters AS c (scope, metric, period, value, updated_at) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (scope, metric, period) DO UPDATE SET value = c.value + EXCLUDED.value, updated_at = EXCLUDED.updated_at
       WHERE $6::bigint IS NULL OR c.value + EXCLUDED.value <= $6::bigint
     RETURNING value`,
    [scope, metric, period, amount, now, limit],
  );
  const row = rows[0];
  if (row) return { ok: true, value: row.value };
  return { ok: false, value: await counterValue(scope, metric, period) };
}

/** Gives back a reservation that was not used (an email that was never handed to the provider). */
export async function release(scope: string, metric: string, period: string, amount = 1): Promise<void> {
  await exec(
    'UPDATE parity.usage_counters SET value = GREATEST(0, value - $4) WHERE scope = $1 AND metric = $2 AND period = $3',
    [scope, metric, period, amount],
  );
}

export interface OrgTotals {
  artifact_bytes: number;
  run_count: number;
  scenario_count: number;
}

export async function orgTotals(orgId: string): Promise<OrgTotals> {
  const row = await maybeOne<OrgTotals>('SELECT artifact_bytes, run_count, scenario_count FROM parity.org_usage WHERE org_id = $1', [orgId]);
  return row ?? { artifact_bytes: 0, run_count: 0, scenario_count: 0 };
}

// ---- ingestion ------------------------------------------------------------------

interface OrgRef {
  id: string;
  plan: string;
}

/** Everything the ingest checks need, in one round trip. */
async function ingestSnapshot(orgId: string, now: number): Promise<{ day: number; month: number; globalDay: number; bytes: number; scenarios: number }> {
  const day = dayPeriod(now);
  const rows = await query<{ k: string; v: number }>(
    `SELECT 'day' AS k, value AS v FROM parity.usage_counters WHERE scope = $1 AND metric = 'runs' AND period = $2
     UNION ALL SELECT 'month', value FROM parity.usage_counters WHERE scope = $1 AND metric = 'runs' AND period = $3
     UNION ALL SELECT 'global', value FROM parity.usage_counters WHERE scope = $4 AND metric = 'runs' AND period = $2
     UNION ALL SELECT 'bytes', artifact_bytes FROM parity.org_usage WHERE org_id = $1
     UNION ALL SELECT 'scenarios', scenario_count FROM parity.org_usage WHERE org_id = $1`,
    [orgId, day, monthPeriod(now), GLOBAL_SCOPE],
  );
  const get = (k: string) => rows.find((r) => r.k === k)?.v ?? 0;
  return { day: get('day'), month: get('month'), globalDay: get('global'), bytes: get('bytes'), scenarios: get('scenarios') };
}

/**
 * Cheap early check, before the request body is read: refuses when a quota is
 * ALREADY exhausted. Advisory only — `reserveIngest` is what decides.
 */
export async function precheckIngest(org: OrgRef, now = Date.now()): Promise<void> {
  const quotas = quotasFor(org);
  const plan = planOf(org);
  const snapshot = await ingestSnapshot(org.id, now);
  const globalCap = config.safeguards.globalIngestPerDay;
  if (globalCap !== null && snapshot.globalDay >= globalCap) {
    throw quotaExceeded({ quota: 'global_ingest_per_day', limit: globalCap, used: snapshot.globalDay, resetsAt: nextDay(now), scope: 'deployment', now });
  }
  if (quotas.runs_per_day !== null && snapshot.day >= quotas.runs_per_day) {
    throw quotaExceeded({ quota: 'runs_per_day', limit: quotas.runs_per_day, used: snapshot.day, resetsAt: nextDay(now), scope: 'organization', plan, now });
  }
  if (quotas.runs_per_month !== null && snapshot.month >= quotas.runs_per_month) {
    throw quotaExceeded({ quota: 'runs_per_month', limit: quotas.runs_per_month, used: snapshot.month, resetsAt: nextMonth(now), scope: 'organization', plan, now });
  }
  if (quotas.storage_bytes !== null && snapshot.bytes >= quotas.storage_bytes) {
    throw quotaExceeded({ quota: 'storage_bytes', limit: quotas.storage_bytes, used: snapshot.bytes, resetsAt: null, scope: 'organization', plan, now });
  }
  if (quotas.scenarios_stored !== null && snapshot.scenarios >= quotas.scenarios_stored) {
    throw quotaExceeded({ quota: 'scenarios_stored', limit: quotas.scenarios_stored, used: snapshot.scenarios, resetsAt: null, scope: 'organization', plan, now });
  }
}

/**
 * Before artifacts are written: would this upload take the organisation past
 * its storage quotas — artifact bytes (R2) or scenario rows (PostgreSQL)?
 */
export async function assertStorageAvailable(org: OrgRef, add: { bytes: number; scenarios: number }, now = Date.now()): Promise<void> {
  const quotas = quotasFor(org);
  if (quotas.storage_bytes === null && quotas.scenarios_stored === null) return;
  const totals = await orgTotals(org.id);
  if (quotas.storage_bytes !== null && totals.artifact_bytes + add.bytes > quotas.storage_bytes) {
    throw quotaExceeded({ quota: 'storage_bytes', limit: quotas.storage_bytes, used: totals.artifact_bytes, resetsAt: null, scope: 'organization', plan: planOf(org), now });
  }
  if (quotas.scenarios_stored !== null && totals.scenario_count + add.scenarios > quotas.scenarios_stored) {
    throw quotaExceeded({ quota: 'scenarios_stored', limit: quotas.scenarios_stored, used: totals.scenario_count, resetsAt: null, scope: 'organization', plan: planOf(org), now });
  }
}

/**
 * The authoritative decision, inside the transaction that stores the run and
 * as its LAST statements (the deployment-wide counter is one row that every
 * ingest touches; holding its lock only until the commit keeps ingests from
 * queueing behind each other). Throwing rolls the run back.
 *
 * The run row is already inserted, so `parity.org_usage` includes its bytes.
 */
export async function reserveIngest(org: OrgRef, now = Date.now()): Promise<void> {
  const quotas = quotasFor(org);
  const plan = planOf(org);
  if (quotas.storage_bytes !== null || quotas.scenarios_stored !== null) {
    const totals = await orgTotals(org.id);
    if (quotas.storage_bytes !== null && totals.artifact_bytes > quotas.storage_bytes) {
      throw quotaExceeded({ quota: 'storage_bytes', limit: quotas.storage_bytes, used: totals.artifact_bytes, resetsAt: null, scope: 'organization', plan, now });
    }
    if (quotas.scenarios_stored !== null && totals.scenario_count > quotas.scenarios_stored) {
      throw quotaExceeded({ quota: 'scenarios_stored', limit: quotas.scenarios_stored, used: totals.scenario_count, resetsAt: null, scope: 'organization', plan, now });
    }
  }
  // Fixed order (organisation day, organisation month, deployment day): no lock cycles.
  const day = await reserve(org.id, 'runs', dayPeriod(now), quotas.runs_per_day, 1, now);
  if (!day.ok) {
    throw quotaExceeded({ quota: 'runs_per_day', limit: quotas.runs_per_day!, used: day.value, resetsAt: nextDay(now), scope: 'organization', plan, now });
  }
  const month = await reserve(org.id, 'runs', monthPeriod(now), quotas.runs_per_month, 1, now);
  if (!month.ok) {
    throw quotaExceeded({ quota: 'runs_per_month', limit: quotas.runs_per_month!, used: month.value, resetsAt: nextMonth(now), scope: 'organization', plan, now });
  }
  const globalCap = config.safeguards.globalIngestPerDay;
  const global = await reserve(GLOBAL_SCOPE, 'runs', dayPeriod(now), globalCap, 1, now);
  if (!global.ok) {
    throw quotaExceeded({ quota: 'global_ingest_per_day', limit: globalCap!, used: global.value, resetsAt: nextDay(now), scope: 'deployment', now });
  }
}

// ---- audit of refusals ----------------------------------------------------------

/**
 * Records that a quota refused something. The first refusal of each quota per
 * organisation (or for the deployment) per UTC day becomes an audit entry and
 * a log line; later ones only increase a counter — a client retrying against
 * an exhausted quota must not be able to fill the audit log.
 *
 * Never throws and never runs inside the caller's (rolled back) transaction.
 */
export async function recordQuotaRefusal(err: HttpError, context: Omit<AuditInput, 'action' | 'metadata' | 'targetType' | 'targetId'> & { now?: number }): Promise<void> {
  const now = context.now ?? Date.now();
  const quota = String(err.extra.quota ?? 'unknown');
  const deployment = err.extra.scope === 'deployment';
  const internal = (err as HttpError & { refusal?: { limit: number; used: number } }).refusal;
  const limit = internal?.limit ?? err.extra.limit ?? null;
  const used = internal?.used ?? err.extra.used ?? null;
  try {
    await outsideTx(async () => {
      const scope = deployment ? GLOBAL_SCOPE : (context.orgId ?? GLOBAL_SCOPE);
      const seen = await reserve(scope, `rejected:${quota}`, dayPeriod(now), null, 1, now);
      if (seen.value !== 1) return;
      console.warn(
        `[parity] quota reached: ${quota} (${deployment ? 'deployment' : `organisation ${context.orgId ?? '?'}`}), limit ${String(limit)}, used ${String(used)}`,
      );
      await recordAudit({
        ...context,
        // A deployment-wide safeguard is the operator's event, not the tenant's that happened to trip it.
        ...(deployment ? { orgId: null, projectId: null } : {}),
        action: deployment ? 'safeguard.triggered' : 'quota.exceeded',
        targetType: 'quota',
        targetId: quota,
        metadata: { quota, limit, used, resets_at: err.extra.resets_at ?? null, scope: err.extra.scope ?? null },
        at: now,
      });
    });
  } catch (auditError) {
    console.error('[parity] could not record a quota refusal:', auditError instanceof Error ? auditError.name : 'unknown');
  }
}

// ---- tokens -----------------------------------------------------------------------

/** Call inside the transaction that inserts the token, after locking the project row. */
export async function assertTokenQuota(org: OrgRef, projectId: string, now = Date.now()): Promise<void> {
  const limit = quotasFor(org).tokens_per_project;
  if (limit === null) return;
  // Bounded by the quota itself and served by project_tokens_project_idx.
  const { n: used } = await one<{ n: number }>(
    'SELECT COUNT(*)::int AS n FROM parity.project_tokens WHERE project_id = $1 AND revoked_at IS NULL',
    [projectId],
  );
  if (used >= limit) {
    throw quotaExceeded({ quota: 'tokens_per_project', limit, used, resetsAt: null, scope: 'organization', plan: planOf(org), now });
  }
}

// ---- email ------------------------------------------------------------------------

export type EmailReservation =
  | { ok: true; release: () => Promise<void> }
  | { ok: false; error: HttpError };

/**
 * Takes one email out of the organisation's daily quota and out of the
 * deployment's daily cap (the circuit breaker). On refusal nothing is taken.
 */
export async function reserveEmail(org: OrgRef, now = Date.now()): Promise<EmailReservation> {
  const period = dayPeriod(now);
  const orgLimit = quotasFor(org).emails_per_day;
  const own = await reserve(org.id, 'emails', period, orgLimit, 1, now);
  if (!own.ok) {
    return { ok: false, error: quotaExceeded({ quota: 'emails_per_day', limit: orgLimit!, used: own.value, resetsAt: nextDay(now), scope: 'organization', plan: planOf(org), now }) };
  }
  const cap = config.safeguards.globalEmailsPerDay;
  const all = await reserve(GLOBAL_SCOPE, 'emails', period, cap, 1, now);
  if (!all.ok) {
    await release(org.id, 'emails', period);
    return { ok: false, error: quotaExceeded({ quota: 'global_emails_per_day', limit: cap!, used: all.value, resetsAt: nextDay(now), scope: 'deployment', now }) };
  }
  return {
    ok: true,
    release: async () => {
      await release(org.id, 'emails', period);
      await release(GLOBAL_SCOPE, 'emails', period);
    },
  };
}

// ---- housekeeping -----------------------------------------------------------------

/** Deletes counters of windows that can no longer matter (called by the cron purge). */
export async function purgeOldCounters(now = Date.now()): Promise<number> {
  const days = await exec(`DELETE FROM parity.usage_counters WHERE period LIKE 'd:%' AND period < $1`, [dayPeriod(now - 35 * DAY_MS)]);
  const months = await exec(`DELETE FROM parity.usage_counters WHERE period LIKE 'm:%' AND period < $1`, [monthPeriod(now - 400 * DAY_MS)]);
  return days + months;
}

// ---- GET /api/orgs/:org/usage -------------------------------------------------------

const meter = (used: number, limit: number | null, resetsAt: number | null): UsageMeterDto => ({
  used,
  limit,
  resets_at: resetsAt === null ? null : new Date(resetsAt).toISOString(),
});

/** Current usage against the plan's quotas. Any member of the organisation may read it. */
export async function getUsage(auth: AuthContext, orgRef: string, now = Date.now()): Promise<UsageResponse> {
  const { org } = requireOrg(auth, orgRef, 'viewer');
  const quotas = quotasFor(org);
  const day = dayPeriod(now);
  const rows = await query<{ k: string; v: number }>(
    `SELECT 'runs_day' AS k, value AS v FROM parity.usage_counters WHERE scope = $1 AND metric = 'runs' AND period = $2
     UNION ALL SELECT 'runs_month', value FROM parity.usage_counters WHERE scope = $1 AND metric = 'runs' AND period = $3
     UNION ALL SELECT 'emails_day', value FROM parity.usage_counters WHERE scope = $1 AND metric = 'emails' AND period = $2
     UNION ALL SELECT 'bytes', artifact_bytes FROM parity.org_usage WHERE org_id = $1
     UNION ALL SELECT 'runs_stored', run_count FROM parity.org_usage WHERE org_id = $1
     UNION ALL SELECT 'scenarios', scenario_count FROM parity.org_usage WHERE org_id = $1
     UNION ALL SELECT 'projects', COUNT(*) FROM parity.projects WHERE org_id = $1`,
    [org.id, day, monthPeriod(now)],
  );
  const get = (k: string) => Number(rows.find((r) => r.k === k)?.v ?? 0);
  return {
    plan: planOf(org),
    ingest_enabled: !config.safeguards.ingestDisabled,
    runs_per_day: meter(get('runs_day'), quotas.runs_per_day, nextDay(now)),
    runs_per_month: meter(get('runs_month'), quotas.runs_per_month, nextMonth(now)),
    storage_bytes: meter(get('bytes'), quotas.storage_bytes, null),
    scenarios_stored: meter(get('scenarios'), quotas.scenarios_stored, null),
    emails_per_day: meter(get('emails_day'), quotas.emails_per_day, nextDay(now)),
    projects: meter(get('projects'), limitsFor(org).max_projects, null),
    runs_stored: get('runs_stored'),
    limits: {
      tokens_per_project: quotas.tokens_per_project,
      scenarios_per_run: config.limits.ingestScenarios,
      report_bytes: config.limits.ingestBodyBytes,
      scenario_bytes: config.limits.scenarioBytes,
      ingest_per_minute_per_token: config.limits.ingestPerMinute,
    },
  };
}
