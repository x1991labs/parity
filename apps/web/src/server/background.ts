/**
 * Work that must not delay the response (sending queued email, analytics).
 *
 * On Cloudflare Workers the task is handed to `ctx.waitUntil` (found through
 * the context OpenNext publishes on globalThis) so the isolate stays alive
 * until it settles; Next's own request context is used when present (Vercel).
 * Elsewhere (next start, scripts, tests) it is plain fire-and-forget.
 *
 * Tasks never reject: failures are logged by name only.
 */
import { outsideTx, withRequestScope } from './db.ts';

type WaitUntil = (promise: Promise<unknown>) => void;
const pending = new Set<Promise<void>>();

function platformWaitUntil(): WaitUntil | null {
  const g = globalThis as Record<symbol, unknown>;
  const cloudflare = g[Symbol.for('__cloudflare-context__')] as { ctx?: { waitUntil?: WaitUntil } } | undefined;
  if (typeof cloudflare?.ctx?.waitUntil === 'function') return (p) => cloudflare.ctx!.waitUntil!(p);
  const next = g[Symbol.for('@next/request-context')] as { get?: () => { waitUntil?: WaitUntil } | undefined } | undefined;
  const waitUntil = next?.get?.()?.waitUntil;
  return typeof waitUntil === 'function' ? waitUntil : null;
}

export function background(name: string, task: () => Promise<unknown>): void {
  // Own connection scope (Workers) and never inside the caller's transaction.
  const promise: Promise<void> = outsideTx(() => withRequestScope(async () => void (await task())))
    .catch((err) => {
      console.error(`[parity] background task "${name}" failed:`, err instanceof Error ? err.name : 'unknown');
    })
    .finally(() => pending.delete(promise));
  pending.add(promise);
  try {
    platformWaitUntil()?.(promise);
  } catch {
    /* outside a request: fire-and-forget */
  }
}

/** Waits for everything started so far (tests, scripts before exit). */
export async function flushBackground(): Promise<void> {
  while (pending.size > 0) await Promise.all([...pending]);
}
