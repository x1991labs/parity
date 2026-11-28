/**
 * `POST /api/internal/cron` — the periodic job: send due email, purge expired
 * runs / deleted organisations, drain the blob purge queue, drop old usage
 * counters. Called by the Worker's `scheduled` handler (Cloudflare Cron
 * Trigger; authorised by the isolate's internal token) or by an external
 * scheduler with `Authorization: Bearer $CRON_SECRET`.
 *
 * The outbox pass here is the sweep for anything the queue did not deliver.
 */
import { assertInternalAuthorized } from './jobs.ts';
import { processOutbox, type OutboxResult } from './outbox.ts';
import { purgeExpired, type PurgeResult } from './retention.ts';

export interface CronResult {
  outbox: OutboxResult;
  purge: PurgeResult;
}

/** The Worker's own cron tick (per-isolate token) or an external scheduler with CRON_SECRET. */
export function assertCronAuthorized(req: Request): void {
  assertInternalAuthorized(req);
}

export async function runCron(req: Request): Promise<CronResult> {
  assertCronAuthorized(req);
  const outbox = await processOutbox({ limit: 200 });
  const purge = await purgeExpired();
  return { outbox, purge };
}
