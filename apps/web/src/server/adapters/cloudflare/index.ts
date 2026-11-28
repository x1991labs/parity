/**
 * Cloudflare bindings, reached through OpenNext's `getCloudflareContext()`.
 *
 * Off Workers (next dev, next start, scripts, tests) there is no context and
 * every accessor returns null, so callers fall back to their portable
 * implementation. Nothing here is cached across requests: the context is
 * request-scoped (AsyncLocalStorage inside the OpenNext worker).
 *
 * The interfaces are the small structural subset this app uses, so tests can
 * pass plain fakes and no Workers types leak into the rest of the server.
 */
import { getCloudflareContext } from '@opennextjs/cloudflare/cloudflare-context';
import { config } from '../../env.ts';

export interface HyperdriveBinding {
  connectionString: string;
}

export interface R2ObjectBodyLike {
  arrayBuffer(): Promise<ArrayBuffer>;
}
export interface R2BucketBinding {
  put(key: string, value: ArrayBuffer | ArrayBufferView): Promise<unknown>;
  get(key: string): Promise<R2ObjectBodyLike | null>;
  delete(keys: string | string[]): Promise<void>;
}

export interface QueueBinding<T = unknown> {
  send(message: T, options?: { contentType?: 'json'; delaySeconds?: number }): Promise<void>;
}

export interface RateLimitBinding {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

/** Binding names are fixed here and in wrangler.jsonc — nowhere else. */
export interface ParityBindings {
  HYPERDRIVE?: HyperdriveBinding;
  PARITY_ARTIFACTS?: R2BucketBinding;
  PARITY_JOBS?: QueueBinding;
  INGEST_RATE_LIMITER?: RateLimitBinding;
  AUTH_RATE_LIMITER?: RateLimitBinding;
}

interface CloudflareContextLike {
  env: ParityBindings;
  ctx?: { waitUntil?: (promise: Promise<unknown>) => void };
}

let override: CloudflareContextLike | null | undefined;

/** Test hook: fake bindings (`null` = explicitly none, `undefined` = back to the real lookup). */
export function setBindingsForTests(env: ParityBindings | null | undefined, waitUntil?: (promise: Promise<unknown>) => void): void {
  override = env === undefined ? undefined : env === null ? null : { env, ctx: waitUntil ? { waitUntil } : undefined };
}

function context(): CloudflareContextLike | null {
  if (override !== undefined) return override;
  if (!config.isWorkers) return null;
  try {
    return getCloudflareContext() as unknown as CloudflareContextLike;
  } catch {
    // Outside a request (module evaluation, a handler that did not go through the OpenNext worker).
    return null;
  }
}

/** The Worker's bindings, or null when not running on Workers. */
export function getBindings(): ParityBindings | null {
  return context()?.env ?? null;
}

/** `ctx.waitUntil` of the current invocation, or null. */
export function getWaitUntil(): ((promise: Promise<unknown>) => void) | null {
  const ctx = context()?.ctx;
  return typeof ctx?.waitUntil === 'function' ? (promise) => ctx.waitUntil!(promise) : null;
}
