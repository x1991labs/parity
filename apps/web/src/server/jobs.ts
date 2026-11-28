/**
 * Asynchronous work: sending queued notification email.
 *
 * Producer (`dispatchOutbox`): after the transaction that queued outbox rows
 * has committed.
 *   - On Workers with the `PARITY_JOBS` queue bound: one small message per
 *     batch of row ids — `{ type: 'outbox', ids: [...] }`. Ids only: the
 *     payload stays in PostgreSQL and is read at send time.
 *   - Otherwise (Node, tests, a Worker without the binding): the previous
 *     behaviour, a background task in the same process.
 *
 * Consumer (`consumeJobs`): called for each queue batch through
 * `POST /api/internal/queue`. Queues deliver at least once; that is safe
 * because the outbox decides who actually sends: a row is claimed with
 * FOR UPDATE SKIP LOCKED, only while it is due, and its idempotency key goes
 * to the email provider. A duplicate delivery finds nothing to claim.
 *
 * The cron sweep (`processOutbox` without ids) remains the safety net for
 * anything a queue message did not finish.
 */
import { getBindings } from './adapters/cloudflare/index.ts';
import { background } from './background.ts';
import { safeEqual, sha256Hex } from './crypto.ts';
import { config } from './env.ts';
import { HttpError, unauthorized } from './errors.ts';
import { bearer } from './http.ts';
import { MAX_TARGET_IDS, OUTBOX_ID, processOutbox } from './outbox.ts';
import {
  DEFAULT_RETRY_DELAY_SECONDS,
  clampDelay,
  currentInternalToken,
  type IncomingJob,
  type JobDecision,
  type JobMessage,
  type QueueRequestBody,
} from './queue-protocol.ts';

/** Ids per queue message: keeps one message far below the 128 KB limit and one consumer call short. */
const IDS_PER_MESSAGE = 25;

export type Dispatch = 'queue' | 'background' | 'none';

/**
 * Hands freshly queued outbox rows to whatever sends them. Never throws: the
 * rows are committed, and the cron sweep delivers them if this does nothing.
 */
export async function dispatchOutbox(ids: string[]): Promise<Dispatch> {
  if (ids.length === 0) return 'none';
  const queue = getBindings()?.PARITY_JOBS;
  if (queue && typeof queue.send === 'function') {
    try {
      for (let i = 0; i < ids.length; i += IDS_PER_MESSAGE) {
        const message: JobMessage = { type: 'outbox', ids: ids.slice(i, i + IDS_PER_MESSAGE) };
        await queue.send(message, { contentType: 'json' });
      }
      return 'queue';
    } catch (err) {
      console.error('[parity] could not enqueue outbox job; sending in the background instead:', err instanceof Error ? err.name : 'unknown');
    }
  }
  background('outbox', () => processOutbox({ limit: ids.length + 10 }));
  return 'background';
}

function parseJob(body: unknown): JobMessage | null {
  const job = body as Partial<JobMessage> | null;
  if (!job || typeof job !== 'object' || job.type !== 'outbox' || !Array.isArray(job.ids)) return null;
  if (job.ids.length === 0 || job.ids.length > MAX_TARGET_IDS) return null;
  if (!job.ids.every((id) => typeof id === 'string' && OUTBOX_ID.test(id))) return null;
  return { type: 'outbox', ids: job.ids };
}

/**
 * Decides every message of a batch. Never throws for a single bad message:
 *   sent / permanently failed / nothing left to do → ack
 *   a row was rescheduled (retryable provider error) → retry when it is due
 *   the work itself blew up (database unreachable)   → retry with backoff
 *   not a message this code understands              → ack and log (retrying cannot help)
 *   held back by an email cap                        → ack; the row stays queued for the cron sweep
 */
export async function consumeJobs(messages: IncomingJob[], now = Date.now()): Promise<JobDecision[]> {
  const decisions: JobDecision[] = [];
  for (const message of messages) {
    const job = parseJob(message.body);
    if (!job) {
      console.error(`[parity] queue message ${String(message.id).slice(0, 64)} is not a known job; dropped`);
      decisions.push({ id: message.id, action: 'ack' });
      continue;
    }
    try {
      const result = await processOutbox({ ids: job.ids, now });
      if (result.retried > 0) {
        const delaySeconds = clampDelay(((result.retry_at ?? now) - now) / 1000 + 1);
        decisions.push({ id: message.id, action: 'retry', delaySeconds });
      } else {
        decisions.push({ id: message.id, action: 'ack' });
      }
    } catch (err) {
      console.error('[parity] outbox job failed; will retry:', err instanceof Error ? err.name : 'unknown');
      decisions.push({ id: message.id, action: 'retry', delaySeconds: clampDelay(DEFAULT_RETRY_DELAY_SECONDS * Math.max(1, message.attempts)) });
    }
  }
  return decisions;
}

// ---- internal endpoints --------------------------------------------------------

/**
 * `/api/internal/*` is for the Worker entry (its per-isolate token) and for an
 * external scheduler holding CRON_SECRET. Anything else is refused; with
 * neither configured the endpoints answer 503.
 */
export function assertInternalAuthorized(req: Request): void {
  const presented = sha256Hex(bearer(req) ?? '');
  const accepted = [currentInternalToken(), config.cronSecret].filter((value): value is string => Boolean(value));
  if (accepted.length === 0) throw new HttpError(503, 'cron_not_configured', 'CRON_SECRET is not set on this server');
  // Hash both sides: constant-time comparison that does not leak a secret's length. Every candidate is compared.
  let ok = false;
  for (const secret of accepted) if (safeEqual(presented, sha256Hex(secret))) ok = true;
  if (!ok) throw unauthorized('Invalid cron credentials');
}

export async function handleQueueRequest(req: Request, body: unknown): Promise<{ decisions: JobDecision[] }> {
  assertInternalAuthorized(req);
  const input = body as Partial<QueueRequestBody> | null;
  const messages = Array.isArray(input?.messages) ? input.messages : [];
  const valid = messages
    .filter((m): m is IncomingJob => typeof m?.id === 'string' && m.id.length > 0 && m.id.length <= 256)
    .slice(0, 100)
    .map((m) => ({ id: m.id, attempts: Number.isInteger(m.attempts) && m.attempts > 0 ? m.attempts : 1, body: m.body }));
  return { decisions: await consumeJobs(valid) };
}
