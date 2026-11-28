/**
 * `POST /api/internal/cron` — the periodic job: send due email, purge expired
 * runs / deleted organisations, drain the blob purge queue. Called by a
 * Cloudflare Cron Trigger (through the Worker's `scheduled` handler) or a
 * scheduled GitHub Action, with `Authorization: Bearer $CRON_SECRET`.
 */
import { safeEqual, sha256Hex } from './crypto.ts';
import { config } from './env.ts';
import { HttpError, unauthorized } from './errors.ts';
import { bearer } from './http.ts';
import { processOutbox, type OutboxResult } from './outbox.ts';
import { purgeExpired, type PurgeResult } from './retention.ts';

export interface CronResult {
  outbox: OutboxResult;
  purge: PurgeResult;
}

export function assertCronAuthorized(req: Request): void {
  const secret = config.cronSecret;
  if (!secret) throw new HttpError(503, 'cron_not_configured', 'CRON_SECRET is not set on this server');
  const presented = bearer(req) ?? '';
  // Hash both sides: constant-time comparison that does not leak the secret's length.
  if (!safeEqual(sha256Hex(presented), sha256Hex(secret))) throw unauthorized('Invalid cron credentials');
}

export async function runCron(req: Request): Promise<CronResult> {
  assertCronAuthorized(req);
  const outbox = await processOutbox({ limit: 200 });
  const purge = await purgeExpired();
  return { outbox, purge };
}
