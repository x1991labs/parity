/**
 * Transactional email outbox (`x1991.email_outbox`, shared by x1991 products;
 * this worker only touches rows with product = 'parity').
 *
 * Enqueue happens inside the transaction that creates the reason to send
 * (a failed run). The UNIQUE idempotency key
 *     parity:run_failed:<run id>:<user id>
 * makes enqueueing idempotent, and the same key is handed to the email
 * provider, so a retry after an ambiguous failure cannot produce a second
 * message either.
 *
 * `processOutbox` claims due rows with FOR UPDATE SKIP LOCKED (two workers
 * never hold the same row), sends outside any transaction, then records the
 * outcome. A claimed row is leased: if the worker dies, it becomes due again.
 */
import {
  getEmailProvider,
  isPermanentEmailError,
  isRetryableEmailError,
  loadEmailPackage,
  type EmailProvider,
  type RunFailedProps,
} from './adapters/email/index.ts';
import { derivedSecret, hmacHex, safeEqual } from './crypto.ts';
import { exec, maybeOne, query, tx } from './db.ts';
import { PRODUCT, config } from './env.ts';
import { HttpError } from './errors.ts';
import { readBody } from './http.ts';
import { claimWebhookEvent, loadOrg } from './platform.ts';
import { recordQuotaRefusal, reserveEmail } from './quotas.ts';

/** Kept here (not imported from ingest.ts) to avoid an import cycle. */
const runUrl = (origin: string, projectSlug: string, runId: string): string =>
  `${origin}/app/projects/${encodeURIComponent(projectSlug)}/runs/${runId}`;

export const MAX_ATTEMPTS = 6;
const LEASE_MS = 10 * 60 * 1000;
const BASE_BACKOFF_MS = 30_000;
const MAX_BACKOFF_MS = 60 * 60 * 1000;

// ---- enqueue ----------------------------------------------------------------

export interface RunFailedInput {
  runId: string;
  projectId: string;
  orgId: string;
  /** Origin for links in the email. */
  origin: string;
  now?: number;
}

/**
 * One queued email per `run_failed` subscriber of the project. Joins the
 * caller's transaction. Returns the ids of the rows that were actually inserted.
 */
export async function enqueueRunFailedEmails(input: RunFailedInput): Promise<string[]> {
  const now = input.now ?? Date.now();
  const rows = await query<{ id: string }>(
    `INSERT INTO x1991.email_outbox (id, product, template, to_email, payload, idempotency_key, status, attempts,
                                     next_attempt_at, created_at, updated_at)
     SELECT 'eml_' || substr(md5(random()::text || n.id), 1, 20), $1, 'parity/run-failed', n.email,
            jsonb_build_object('run_id', $2::text, 'project_id', $3::text, 'org_id', $4::text, 'user_id', n.user_id,
                               'subscription_id', n.id, 'origin', $5::text),
            'parity:run_failed:' || $2::text || ':' || n.user_id, 'queued', 0, $6, $6, $6
       FROM parity.notification_subscriptions n
      WHERE n.project_id = $3 AND n.event = 'run_failed' AND n.email <> ''
     ON CONFLICT (idempotency_key) DO NOTHING
     RETURNING id`,
    [PRODUCT, input.runId, input.projectId, input.orgId, input.origin, now],
  );
  return rows.map((row) => row.id);
}

// ---- unsubscribe links -------------------------------------------------------

export const unsubscribeToken = (subscriptionId: string): string => hmacHex(derivedSecret('unsubscribe'), subscriptionId);

export function unsubscribeUrl(origin: string, subscriptionId: string): string {
  return `${origin}/api/notifications/unsubscribe?s=${encodeURIComponent(subscriptionId)}&t=${unsubscribeToken(subscriptionId)}`;
}

export function verifyUnsubscribeToken(subscriptionId: string, token: string): boolean {
  return safeEqual(token, unsubscribeToken(subscriptionId));
}

// ---- render -----------------------------------------------------------------

interface OutboxRow {
  id: string;
  template: string;
  to_email: string;
  payload: Record<string, unknown>;
  idempotency_key: string;
  attempts: number;
}

interface RunFacts {
  project_name: string;
  project_slug: string;
  org_name: string;
  baseline_revision: string;
  candidate_revision: string;
  pull_request: number | null;
  repository: string | null;
  total: number;
  unchanged: number;
  changed: number;
  errors: number;
  inconclusive: number;
}

/** Thrown when the email no longer has a subject (run deleted, unsubscribed). Never retried. */
class Obsolete extends Error {}

/**
 * Props are rebuilt from light table columns at send time. The queue stores
 * ids only — no report content sits in the outbox.
 */
async function runFailedProps(payload: Record<string, unknown>): Promise<RunFailedProps> {
  const runId = String(payload.run_id ?? '');
  const subscriptionId = String(payload.subscription_id ?? '');
  const origin = config.appUrl ?? String(payload.origin ?? '');
  const facts = await maybeOne<RunFacts>(
    `SELECT p.name AS project_name, p.slug AS project_slug, o.name AS org_name,
            r.baseline_revision, r.candidate_revision, r.pull_request, r.repository,
            r.total, r.unchanged, r.changed, r.errors, r.inconclusive
       FROM parity.runs r
       JOIN parity.projects p ON p.id = r.project_id
       JOIN x1991.organizations o ON o.id = p.org_id AND o.deleted_at IS NULL
      WHERE r.id = $1 AND p.id = $2 AND p.org_id = $3`,
    [runId, String(payload.project_id ?? ''), String(payload.org_id ?? '')],
  );
  if (!facts) throw new Obsolete('run no longer exists');
  if (!(await maybeOne('SELECT 1 AS ok FROM parity.notification_subscriptions WHERE id = $1', [subscriptionId]))) {
    throw new Obsolete('recipient unsubscribed');
  }
  const top = await query<{ name: string; difference_count: number; first: string | null }>(
    `SELECT s.name, s.difference_count,
            (SELECT d.kind || ' at ' || d.path FROM parity.run_differences d
              WHERE d.run_id = s.run_id AND d.scenario_id = s.scenario_id ORDER BY d.difference_id LIMIT 1) AS first
       FROM parity.scenarios s
      WHERE s.run_id = $1 AND s.outcome IN ('changed', 'error')
      ORDER BY (s.outcome = 'changed') DESC, s.position LIMIT 5`,
    [runId],
  );
  return {
    projectName: facts.project_name,
    orgName: facts.org_name,
    runUrl: runUrl(origin, facts.project_slug, runId),
    ...(facts.baseline_revision ? { baselineRevision: facts.baseline_revision } : {}),
    ...(facts.candidate_revision ? { candidateRevision: facts.candidate_revision } : {}),
    ...(facts.pull_request !== null ? { pullRequest: facts.pull_request } : {}),
    ...(facts.repository ? { repository: facts.repository } : {}),
    summary: { total: facts.total, unchanged: facts.unchanged, changed: facts.changed, errors: facts.errors, inconclusive: facts.inconclusive },
    topChanges: top.map((row) => ({
      scenario: row.name.slice(0, 200),
      message: (row.first
        ? `${row.difference_count} difference${row.difference_count === 1 ? '' : 's'} — ${row.first}`
        : 'did not complete'
      ).slice(0, 300),
    })),
    unsubscribeUrl: unsubscribeUrl(origin, subscriptionId),
  };
}

// ---- process ----------------------------------------------------------------

export interface OutboxResult {
  claimed: number;
  sent: number;
  retried: number;
  failed: number;
  /** Held back by a daily email quota or the deployment-wide cap; still queued. */
  deferred: number;
  /** Earliest time a retried row becomes due again (ms), or null when nothing was retried. */
  retry_at: number | null;
}

/** Exponential backoff with ±20% jitter, never shorter than the provider's Retry-After. */
export function retryDelayMs(attempts: number, retryAfterSeconds?: number, random = Math.random()): number {
  const base = Math.min(MAX_BACKOFF_MS, BASE_BACKOFF_MS * 2 ** Math.max(0, attempts - 1));
  const jittered = Math.round(base * (0.8 + random * 0.4));
  return Math.max(jittered, Math.min(24 * 60 * 60, Math.max(0, retryAfterSeconds ?? 0)) * 1000);
}

/** What to do with a send error: retry only network / 5xx / 429 (RetryableEmailError), fail everything else. */
export function classifySendError(err: unknown, attempts: number): { action: 'retry' | 'fail'; delayMs: number; message: string } {
  const name = err instanceof Error ? err.name : 'Error';
  // Messages are ours or the email package's (status codes, validation); never message content.
  const message = `${name}: ${err instanceof Error ? err.message : 'unknown'}`.slice(0, 300);
  if (err instanceof Obsolete) return { action: 'fail', delayMs: 0, message: err.message };
  if (isPermanentEmailError(err)) return { action: 'fail', delayMs: 0, message };
  const retryAfter = isRetryableEmailError(err) ? err.retryAfterSeconds : undefined;
  // Unknown errors (a dropped connection surfacing as TypeError, …) are treated as transient.
  if (attempts >= MAX_ATTEMPTS) return { action: 'fail', delayMs: 0, message: `${message} (gave up after ${attempts} attempts)` };
  return { action: 'retry', delayMs: retryDelayMs(attempts, retryAfter), message };
}

/** Outbox ids as this module generates them; anything else in a queue message is ignored. */
export const OUTBOX_ID = /^eml_[0-9a-f]{1,40}$/;
/** Most ids one claim may target (one queue message carries at most this many). */
export const MAX_TARGET_IDS = 100;

async function claim(limit: number, now: number, ids: string[] | null): Promise<OutboxRow[]> {
  const only = ids ? ` AND id IN (${ids.map((_, i) => `$${i + 5}`).join(', ')})` : '';
  return tx(() =>
    query<OutboxRow>(
      `UPDATE x1991.email_outbox SET status = 'sending', attempts = attempts + 1, next_attempt_at = $3, updated_at = $2
        WHERE id IN (
          SELECT id FROM x1991.email_outbox
           WHERE product = $1 AND status IN ('queued', 'sending') AND next_attempt_at <= $2${only}
           ORDER BY next_attempt_at, id
           LIMIT $4
           FOR UPDATE SKIP LOCKED)
       RETURNING id, template, to_email, payload, idempotency_key, attempts`,
      [PRODUCT, now, now + LEASE_MS, limit, ...(ids ?? [])],
    ),
  );
}

/** How long a row held back by a quota waits before it is looked at again. */
const HOLD_MS = 30 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Puts claimed rows back in the queue without spending an attempt: the email
 * was not tried, it was held back. Nothing is ever dropped here.
 */
async function hold(ids: string[], reason: string, until: number): Promise<void> {
  if (ids.length === 0) return;
  await exec(
    `UPDATE x1991.email_outbox SET status = 'queued', attempts = GREATEST(0, attempts - 1), next_attempt_at = $1, last_error = $2, updated_at = $3
      WHERE id IN (${ids.map((_, i) => `$${i + 4}`).join(', ')}) AND status = 'sending'`,
    [until, reason, Date.now(), ...ids],
  );
}

export interface ProcessOutboxOptions {
  limit?: number;
  now?: number;
  /** Only these rows (a queue message). They are still claimed only when due and not held by another worker. */
  ids?: string[];
}

export async function processOutbox(options: ProcessOutboxOptions = {}): Promise<OutboxResult> {
  const now = options.now ?? Date.now();
  const result: OutboxResult = { claimed: 0, sent: 0, retried: 0, failed: 0, deferred: 0, retry_at: null };
  const ids = options.ids ? [...new Set(options.ids.filter((id) => OUTBOX_ID.test(id)))].slice(0, MAX_TARGET_IDS) : null;
  if (ids && ids.length === 0) return result;
  // Loaded before anything is claimed, so a load failure costs no attempt.
  const email = await loadEmailPackage();
  const rows = await claim(Math.max(1, Math.min(options.limit ?? ids?.length ?? 50, 500)), now, ids);
  result.claimed = rows.length;
  if (rows.length === 0) return result;
  let provider: EmailProvider;
  try {
    provider = getEmailProvider(email);
  } catch (err) {
    // A deployment problem (unknown provider, missing key): release the claims and give back the
    // attempt the claim took, so an outage cannot push a message to its attempt limit unsent.
    console.error('[parity] email provider unavailable:', err instanceof Error ? err.message : 'unknown');
    const retryAt = now + 5 * 60_000;
    await exec(
      `UPDATE x1991.email_outbox SET status = 'queued', attempts = GREATEST(0, attempts - 1), next_attempt_at = $1, last_error = 'email provider not configured', updated_at = $2
        WHERE id IN (${rows.map((_, i) => `$${i + 3}`).join(', ')}) AND status = 'sending'`,
      [retryAt, now, ...rows.map((r) => r.id)],
    );
    result.retried = rows.length;
    result.retry_at = retryAt;
    return result;
  }

  // Plans are looked up once per organisation per batch.
  const plans = new Map<string, string>();
  const planOfOrg = async (orgId: string): Promise<string> => {
    let plan = plans.get(orgId);
    if (plan === undefined) {
      plan = (await loadOrg(orgId))?.plan ?? 'free';
      plans.set(orgId, plan);
    }
    return plan;
  };
  // Looked at again in half an hour, or when the UTC day (and with it the quota window) turns over.
  const holdUntil = Math.min(now + HOLD_MS, Math.floor(now / DAY_MS) * DAY_MS + DAY_MS);

  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]!;
    let reservation: { release: () => Promise<void> } | null = null;
    try {
      if (row.template !== 'parity/run-failed') throw new Obsolete(`unknown template "${row.template.slice(0, 60)}"`);
      const props = await runFailedProps(row.payload);
      const rendered = await email.renderEmail('parity/run-failed', props);

      // Spending safeguards, checked right before the provider is called (so an
      // obsolete row never uses up quota): the organisation's daily quota, then
      // the deployment-wide daily cap — the circuit breaker.
      const orgId = String(row.payload.org_id ?? '');
      const reserved = await reserveEmail({ id: orgId, plan: await planOfOrg(orgId) }, now);
      if (!reserved.ok) {
        const deployment = reserved.error.extra.scope === 'deployment';
        // The circuit breaker stops the whole batch; an organisation's quota only stops its own row.
        const held = deployment ? rows.slice(index).map((r) => r.id) : [row.id];
        await hold(
          held,
          deployment ? 'held: daily email cap of the service reached' : 'held: daily email quota of the organisation reached',
          holdUntil,
        );
        await recordQuotaRefusal(reserved.error, {
          orgId: deployment ? null : orgId,
          projectId: deployment ? null : String(row.payload.project_id ?? '') || null,
          now,
        });
        result.deferred += held.length;
        if (deployment) break;
        continue;
      }
      reservation = reserved;

      const sent = await provider.send({
        from: email.senderFor('parity', process.env),
        to: row.to_email,
        subject: rendered.subject,
        html: rendered.html,
        text: rendered.text,
        idempotencyKey: row.idempotency_key,
        tags: { product: PRODUCT, template: 'run_failed' },
        headers: email.listUnsubscribeHeaders(props.unsubscribeUrl),
      });
      reservation = null; // spent
      // Guarded by status: a delivery webhook may already have moved the row further.
      await exec(
        `UPDATE x1991.email_outbox SET status = CASE WHEN status = 'sending' THEN 'sent' ELSE status END,
                provider = $2, provider_message_id = $3, last_error = NULL, updated_at = $4 WHERE id = $1`,
        [row.id, provider.name, sent.id, Date.now()],
      );
      result.sent++;
    } catch (err) {
      // Nothing reached the provider (as far as we know): give the reservation back.
      if (reservation) await reservation.release().catch(() => {});
      const decision = classifySendError(err, row.attempts);
      if (decision.action === 'retry') {
        const retryAt = Date.now() + decision.delayMs;
        await exec(
          `UPDATE x1991.email_outbox SET status = 'queued', next_attempt_at = $2, last_error = $3, updated_at = $4 WHERE id = $1`,
          [row.id, retryAt, decision.message, Date.now()],
        );
        result.retried++;
        result.retry_at = result.retry_at === null ? retryAt : Math.min(result.retry_at, retryAt);
      } else {
        await exec(`UPDATE x1991.email_outbox SET status = 'failed', last_error = $2, updated_at = $3 WHERE id = $1`, [
          row.id,
          decision.message,
          Date.now(),
        ]);
        result.failed++;
      }
    }
  }
  return result;
}

// ---- delivery status (Resend webhook) ----------------------------------------

export interface DeliveryWebhookResult {
  received: true;
  duplicate: boolean;
  handled: boolean;
}

export async function handleResendWebhook(req: Request): Promise<DeliveryWebhookResult> {
  const secret = config.resendWebhookSecret;
  if (!secret) throw new HttpError(503, 'email_webhook_not_configured', 'RESEND_WEBHOOK_SECRET is not set on this server');
  const raw = (await readBody(req, 1024 * 1024)).toString('utf8');
  const { verifyResendWebhook } = await loadEmailPackage();
  let event: ReturnType<typeof verifyResendWebhook>;
  try {
    event = verifyResendWebhook(raw, req.headers, secret);
  } catch (err) {
    const reason = (err as { reason?: unknown } | null)?.reason;
    // Signature valid, but not about an email (e.g. contact.created): acknowledge so Resend stops retrying.
    if (reason === 'unsupported_event') return { received: true, duplicate: false, handled: false };
    throw new HttpError(400, 'invalid_signature', 'Webhook verification failed', typeof reason === 'string' ? { reason } : {});
  }
  return applyDeliveryEvent(event);
}

export async function applyDeliveryEvent(event: { type: string; id: string; data: { email_id: string } }): Promise<DeliveryWebhookResult> {
  return tx(async () => {
    if (!(await claimWebhookEvent('resend', event.id, event.type))) return { received: true, duplicate: true, handled: false };
    const now = Date.now();
    const id = String(event.data.email_id);
    let updated = 0;
    switch (event.type) {
      case 'email.sent':
        updated = await exec(
          `UPDATE x1991.email_outbox SET status = 'sent', updated_at = $2 WHERE provider_message_id = $1 AND status IN ('queued', 'sending')`,
          [id, now],
        );
        break;
      case 'email.delivered':
        updated = await exec(
          `UPDATE x1991.email_outbox SET status = 'delivered', last_error = NULL, updated_at = $2
            WHERE provider_message_id = $1 AND status IN ('queued', 'sending', 'sent')`,
          [id, now],
        );
        break;
      case 'email.bounced':
      case 'email.complained': {
        const status = event.type === 'email.bounced' ? 'bounced' : 'complained';
        const rows = await query<{ payload: Record<string, unknown> }>(
          `UPDATE x1991.email_outbox SET status = $2, updated_at = $3 WHERE provider_message_id = $1 RETURNING payload`,
          [id, status, now],
        );
        updated = rows.length;
        // Stop mailing an address that bounces or complains.
        for (const row of rows) {
          if (typeof row.payload?.subscription_id === 'string') {
            await exec('DELETE FROM parity.notification_subscriptions WHERE id = $1', [row.payload.subscription_id]);
          }
        }
        break;
      }
      case 'email.delivery_delayed':
        updated = await exec(
          `UPDATE x1991.email_outbox SET last_error = 'delivery delayed', updated_at = $2
            WHERE provider_message_id = $1 AND status IN ('queued', 'sending', 'sent')`,
          [id, now],
        );
        break;
      default:
        break;
    }
    return { received: true, duplicate: false, handled: updated > 0 };
  });
}
