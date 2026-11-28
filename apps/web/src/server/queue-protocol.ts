/**
 * The contract between the custom Worker entry (cloudflare/worker.ts) and the
 * application, for work that does not arrive as a browser or CLI request:
 * queue batches and cron ticks.
 *
 * DEPENDENCY-FREE ON PURPOSE. The Worker entry is bundled by Wrangler, outside
 * the Next.js build; it imports this file and nothing else from the server, so
 * it stays a few hundred bytes and there is exactly one copy of the
 * application code in the Worker. The entry forwards a batch to
 * `POST /api/internal/queue` (through the OpenNext handler, in the same
 * isolate), the application decides per message, and `settleBatch` applies the
 * decisions to the real batch.
 */

/** Messages on the `PARITY_JOBS` queue. Ids only — never payloads, never report content. */
export type JobMessage = { type: 'outbox'; ids: string[] };

/** One delivered message, as forwarded to the application. */
export interface IncomingJob {
  /** Queue message id. */
  id: string;
  /** Delivery attempt, starting at 1. */
  attempts: number;
  body: unknown;
}

export type JobDecision = { id: string; action: 'ack' } | { id: string; action: 'retry'; delaySeconds: number };

export interface QueueRequestBody {
  queue: string;
  messages: IncomingJob[];
}
export interface QueueResponseBody {
  decisions: JobDecision[];
}

/** The part of a Cloudflare `Message` this code uses. */
export interface QueueMessageLike {
  readonly id: string;
  readonly attempts: number;
  readonly body: unknown;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}
/** The part of a Cloudflare `MessageBatch` this code uses. */
export interface QueueBatchLike {
  readonly queue: string;
  readonly messages: readonly QueueMessageLike[];
}

/** Cloudflare Queues accept a retry delay of at most 12 hours. */
export const MAX_RETRY_DELAY_SECONDS = 12 * 60 * 60;
/** Delay used when the application could not be reached or did not answer for a message. */
export const DEFAULT_RETRY_DELAY_SECONDS = 30;

export const clampDelay = (seconds: number): number =>
  Number.isFinite(seconds) ? Math.min(MAX_RETRY_DELAY_SECONDS, Math.max(1, Math.ceil(seconds))) : DEFAULT_RETRY_DELAY_SECONDS;

export const toIncoming = (batch: QueueBatchLike): QueueRequestBody => ({
  queue: batch.queue,
  messages: batch.messages.map((message) => ({ id: message.id, attempts: message.attempts, body: message.body })),
});

/**
 * Acknowledges or retries every message of the batch, one by one. A message
 * without a decision is retried: at-least-once delivery is safe because the
 * outbox enforces exactly-once per run and recipient.
 */
export function settleBatch(batch: QueueBatchLike, decisions: readonly JobDecision[]): { acked: number; retried: number } {
  const byId = new Map(decisions.map((decision) => [decision.id, decision]));
  let acked = 0;
  let retried = 0;
  for (const message of batch.messages) {
    const decision = byId.get(message.id);
    if (decision?.action === 'ack') {
      message.ack();
      acked++;
    } else {
      message.retry({ delaySeconds: clampDelay(decision?.action === 'retry' ? decision.delaySeconds : DEFAULT_RETRY_DELAY_SECONDS) });
      retried++;
    }
  }
  return { acked, retried };
}

/** The application could not take the batch at all (it threw, or answered with an error). */
export function retryBatch(batch: QueueBatchLike, delaySeconds = DEFAULT_RETRY_DELAY_SECONDS): void {
  for (const message of batch.messages) message.retry({ delaySeconds: clampDelay(delaySeconds * Math.max(1, message.attempts)) });
}

// ---- internal calls ----------------------------------------------------------

/**
 * A random token the Worker entry creates once per isolate and presents on its
 * own calls to `/api/internal/*`. It lives only in the isolate's memory (on
 * globalThis, which the entry and the application share), so nothing outside
 * the isolate can know it and no secret has to be configured for cron or
 * queues to work.
 */
const INTERNAL_TOKEN = Symbol.for('parity.internal-token');

type Holder = { [INTERNAL_TOKEN]?: string };

/** Worker entry only. Must be called while handling an event (random values are not available at module scope on Workers). */
export function internalToken(): string {
  const holder = globalThis as Holder;
  if (!holder[INTERNAL_TOKEN]) {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    holder[INTERNAL_TOKEN] = Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
  }
  return holder[INTERNAL_TOKEN];
}

/** Application side: the token of this isolate, or null when no Worker entry created one. */
export function currentInternalToken(): string | null {
  return (globalThis as Holder)[INTERNAL_TOKEN] ?? null;
}

/** Test hook. */
export function setInternalTokenForTests(token: string | null): void {
  const holder = globalThis as Holder;
  if (token === null) delete holder[INTERNAL_TOKEN];
  else holder[INTERNAL_TOKEN] = token;
}

export const isLoopbackHost = (hostname: string): boolean =>
  hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1' || hostname.endsWith('.localhost');
