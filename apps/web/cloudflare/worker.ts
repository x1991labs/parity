/**
 * The Worker entry (`main` in wrangler.jsonc).
 *
 * OpenNext generates `.open-next/worker.js`, which only handles `fetch`. This
 * file wraps it — following OpenNext's custom-worker guidance — and adds the
 * two event sources a Next.js app does not have:
 *
 *   queue      batches from the `parity-jobs` queue (notification email)
 *   scheduled  the Cron Trigger (sweep: due email, retention, purge)
 *
 * Both are forwarded to the application through the same OpenNext handler, as
 * internal requests inside this isolate:
 *
 *   queue      → POST /api/internal/queue   → per-message ack / retry
 *   scheduled  → POST /api/internal/cron
 *
 * so there is exactly one copy of the application code and one place where
 * bindings, the database scope and errors are handled. Nothing leaves the
 * Worker: `handler.fetch` is a function call, not a network request. The calls
 * are authorised by a random token that exists only in this isolate's memory
 * (src/server/queue-protocol.ts), so cron and queues need no configured secret.
 *
 * This file must stay tiny: it imports the generated worker and one
 * dependency-free module, nothing else from the application.
 *
 * `.open-next/worker.js` exists only after `npm run cf:build`.
 */
// @ts-ignore `.open-next/worker.js` is generated at build time
import handler from '../.open-next/worker.js';
import {
  internalToken,
  isLoopbackHost,
  retryBatch,
  settleBatch,
  toIncoming,
  type QueueBatchLike,
  type QueueResponseBody,
} from '../src/server/queue-protocol.ts';

interface Env {
  PARITY_APP_URL?: string;
  PARITY_SITE_ONLY?: string;
  PARITY_LOCAL_PREVIEW?: string;
  [binding: string]: unknown;
}
interface Context {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}
type Fetch = (request: Request, env: Env, ctx: Context) => Promise<Response>;

const app: { fetch: Fetch } = handler;

/** An internal call to the application: same isolate, no network. */
function internal(path: string, env: Env, ctx: Context, body?: unknown): Promise<Response> {
  const origin = env.PARITY_APP_URL || 'http://localhost';
  return app.fetch(
    new Request(new URL(path, origin), {
      method: 'POST',
      headers: { authorization: `Bearer ${internalToken()}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    ctx,
  );
}

export default {
  async fetch(request: Request, env: Env, ctx: Context): Promise<Response> {
    // The local preview enables development sign-in. It must never answer on a
    // real hostname, whatever else is misconfigured: fail closed.
    if (env.PARITY_LOCAL_PREVIEW === '1' && !isLoopbackHost(new URL(request.url).hostname)) {
      return new Response('PARITY_LOCAL_PREVIEW is set: this Worker only serves localhost. Remove the variable to deploy.\n', {
        status: 503,
        headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' },
      });
    }
    // Pre-launch, site-only deployment: the public pages only. There is no
    // database, identity provider or storage behind this Worker, so nothing
    // that needs one is reachable.
    if (env.PARITY_SITE_ONLY === '1') {
      const { pathname } = new URL(request.url);
      if (pathname === '/api' || pathname.startsWith('/api/')) {
        return Response.json({ error: { code: 'not_available', message: 'The hosted service is not open yet.' } }, { status: 503, headers: { 'cache-control': 'no-store' } });
      }
      if (/^\/(app|sign-in|sign-up)(\/|$)/.test(pathname)) return Response.redirect(new URL('/', request.url).href, 302);
    }
    return app.fetch(request, env, ctx);
  },

  /** Queue consumer. At-least-once delivery is safe: the outbox decides who sends (see src/server/jobs.ts). */
  async queue(batch: QueueBatchLike, env: Env, ctx: Context): Promise<void> {
    let decisions: QueueResponseBody['decisions'];
    try {
      const response = await internal('/api/internal/queue', env, ctx, toIncoming(batch));
      if (!response.ok) throw new Error(`status ${response.status}`);
      decisions = ((await response.json()) as QueueResponseBody).decisions;
    } catch (err) {
      // The application could not take the batch (database down, a deploy in progress): retry all, with backoff.
      console.error(`[parity] queue batch of ${batch.messages.length} not processed:`, err instanceof Error ? err.message : 'unknown');
      retryBatch(batch);
      return;
    }
    const settled = settleBatch(batch, decisions);
    console.log(`[parity] queue ${batch.queue}: ${settled.acked} acknowledged, ${settled.retried} to retry`);
  },

  /** Cron Trigger: the sweep for anything a queue message did not finish, plus retention. */
  async scheduled(_controller: unknown, env: Env, ctx: Context): Promise<void> {
    if (env.PARITY_SITE_ONLY === '1') return; // nothing to sweep without a backend
    const response = await internal('/api/internal/cron', env, ctx);
    const text = await response.text();
    if (!response.ok) throw new Error(`[parity] cron run failed: ${response.status}`);
    console.log(`[parity] cron: ${text.slice(0, 500)}`);
  },
};
