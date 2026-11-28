/**
 * Rate-limit port: in-memory token buckets.
 *
 * Per-process only. On Cloudflare Workers that means per isolate: each isolate
 * enforces its own budget and isolates are recycled freely, so this is a
 * best-effort brake, not a hard quota. A Cloudflare rate-limit binding
 * (`env.RATE_LIMITER.limit({ key })`) can replace `takeToken` behind the same
 * signature when a strict limit is needed.
 */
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
