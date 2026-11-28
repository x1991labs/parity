/**
 * Rate-limit port.
 *
 *   Workers with a rate-limit binding → the Workers Rate Limiting API
 *       (`env.<BINDING>.limit({ key })`). Counters are shared by every isolate
 *       in a Cloudflare location, so the limit survives isolate recycling. The
 *       budget and window are fixed in wrangler.jsonc (`ratelimits`), not
 *       here; the limit is approximate and per location by design.
 *   everywhere else → in-memory token buckets (`takeToken`). Per process, which
 *       on Workers would mean per isolate: a best-effort brake only.
 *
 * Neither is a quota. Hard, plan-aware limits live in quotas.ts and are
 * counted in PostgreSQL.
 */
import { getBindings, type ParityBindings, type RateLimitBinding } from '../cloudflare/index.ts';

interface Bucket {
  tokens: number;
  updated: number;
}

const buckets = new Map<string, Bucket>();
const MAX_BUCKETS = 50_000;

export interface RateDecision {
  allowed: boolean;
  /** Seconds until one token is available. */
  retryAfter: number;
}

/**
 * The local implementation.
 * @param key      unique bucket key (include a namespace)
 * @param capacity burst size (0 = unlimited)
 * @param perMs    time in which `capacity` tokens refill
 */
export function takeToken(key: string, capacity: number, perMs: number, now = Date.now()): RateDecision {
  if (capacity <= 0) return { allowed: true, retryAfter: 0 };
  const rate = capacity / perMs;
  let bucket = buckets.get(key);
  if (!bucket) {
    if (buckets.size >= MAX_BUCKETS) sweep(now, perMs);
    bucket = { tokens: capacity, updated: now };
    buckets.set(key, bucket);
  } else {
    bucket.tokens = Math.min(capacity, bucket.tokens + (now - bucket.updated) * rate);
    bucket.updated = now;
  }
  if (bucket.tokens >= 1) {
    bucket.tokens -= 1;
    return { allowed: true, retryAfter: 0 };
  }
  return { allowed: false, retryAfter: Math.max(1, Math.ceil((1 - bucket.tokens) / rate / 1000)) };
}

function sweep(now: number, perMs: number): void {
  for (const [key, bucket] of buckets) {
    if (now - bucket.updated > perMs) buckets.delete(key);
  }
  if (buckets.size >= MAX_BUCKETS) buckets.clear();
}

/** Test helper. */
export function resetRateLimits(): void {
  buckets.clear();
}

/** A named limiter and the binding that enforces it on Workers. */
export type RateLimiterName = 'ingest' | 'auth';

const BINDING_OF: Record<RateLimiterName, keyof Pick<ParityBindings, 'INGEST_RATE_LIMITER' | 'AUTH_RATE_LIMITER'>> = {
  ingest: 'INGEST_RATE_LIMITER',
  auth: 'AUTH_RATE_LIMITER',
};

export interface RateLimitRequest {
  limiter: RateLimiterName;
  /** What is being limited (a token id, an address). */
  key: string;
  /** Budget for the in-memory implementation; 0 = unlimited, for BOTH implementations. */
  capacity: number;
  /** Window of the in-memory implementation; also the Retry-After reported for the binding. */
  perMs: number;
}

function isRateLimitBinding(value: unknown): value is RateLimitBinding {
  return typeof (value as RateLimitBinding | undefined)?.limit === 'function';
}

/**
 * One rate-limit decision through whichever implementation is available.
 * A failing binding never blocks traffic: the in-memory limiter decides instead.
 */
export async function rateLimit(request: RateLimitRequest, now = Date.now()): Promise<RateDecision> {
  if (request.capacity <= 0) return { allowed: true, retryAfter: 0 };
  const binding = getBindings()?.[BINDING_OF[request.limiter]];
  if (isRateLimitBinding(binding)) {
    try {
      const { success } = await binding.limit({ key: request.key });
      // The binding does not say when the window ends; the whole window is the honest upper bound.
      return success ? { allowed: true, retryAfter: 0 } : { allowed: false, retryAfter: Math.max(1, Math.ceil(request.perMs / 1000)) };
    } catch {
      console.error(`[parity] rate-limit binding ${BINDING_OF[request.limiter]} failed; using the in-memory limiter`);
    }
  }
  return takeToken(`${request.limiter}:${request.key}`, request.capacity, request.perMs, now);
}
