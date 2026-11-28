/**
 * Optional custom Worker entry: the OpenNext-generated worker plus a
 * `scheduled` handler, so a Cloudflare Cron Trigger can drive
 * POST /api/internal/cron (send due email, purge expired data).
 *
 * Not active by default. To enable: set `"main": "cloudflare/worker.ts"` and
 * uncomment `triggers` in wrangler.jsonc, and set the CRON_SECRET secret.
 * `.open-next/worker.js` exists only after `npm run cf:build`.
 */
// @ts-expect-error generated at build time
import handler from '../.open-next/worker.js';

interface Env {
  CRON_SECRET?: string;
  PARITY_APP_URL?: string;
}
interface Context {
  waitUntil(promise: Promise<unknown>): void;
}

export default {
  fetch: handler.fetch,

  async scheduled(_controller: unknown, env: Env, ctx: Context): Promise<void> {
    if (!env.CRON_SECRET) {
      console.warn('[parity] cron tick ignored: CRON_SECRET is not set');
      return;
    }
    const origin = env.PARITY_APP_URL ?? 'https://parity-web.internal';
    const request = new Request(`${origin}/api/internal/cron`, {
      method: 'POST',
      headers: { authorization: `Bearer ${env.CRON_SECRET}` },
    });
    ctx.waitUntil(
      Promise.resolve(handler.fetch(request, env, ctx)).then(async (res: Response) => {
        if (!res.ok) console.error(`[parity] cron run failed: ${res.status}`);
        await res.arrayBuffer().catch(() => {});
      }),
    );
  },
};
