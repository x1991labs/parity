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
import { releaseExpiredReservations } from './usage-ledger.ts';

export interface CronResult {
  outbox: OutboxResult;
  purge: PurgeResult;
  /** Usage reservations released because nothing ever reported them finished. */
  usage: { reservations_released: number };
}

/** The Worker's own cron tick (per-isolate token) or an external scheduler with CRON_SECRET. */
export function assertCronAuthorized(req: Request): void {
  assertInternalAuthorized(req);
}

export async function runCron(req: Request): Promise<CronResult> {
  assertCronAuthorized(req);
  // Independent jobs: email trouble must not stop retention, and the other way round.
  const [outbox, purge, usage] = await Promise.allSettled([processOutbox({ limit: 200 }), purgeExpired(), releaseExpiredReservations()]);
  if (outbox.status === 'rejected') throw outbox.reason;
  if (purge.status === 'rejected') throw purge.reason;
  if (usage.status === 'rejected') throw usage.reason;
  return { outbox: outbox.value, purge: purge.value, usage: { reservations_released: usage.value } };
}
