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
import { managedExecutionEnabled } from './gates.ts';
import { sweepProbes } from './managed/probe-dispatch.ts';
import { sweepManagedRuns, type ManagedSweepResult } from './managed/runs.ts';
import { recheckDueDestinations } from './managed/verification.ts';
import { releaseExpiredReservations } from './usage-ledger.ts';

export interface CronResult {
  outbox: OutboxResult;
  purge: PurgeResult;
  /** Usage reservations released because nothing ever reported them finished. */
  usage: { reservations_released: number };
  /** Managed runs closed because their lease or their place in the queue ran out, and verifications re-checked. */
  managed: ManagedSweepResult & {
    destinations_rechecked: number;
    destinations_revoked: number;
    /** Re-checks by the well-known HTTP method handed to the executor as probes; this job sends nothing itself. */
    probes_queued: number;
    /** Probes nobody collected or answered in time: closed, proving nothing. */
    probes_expired: number;
  };
}

/** The Worker's own cron tick (per-isolate token) or an external scheduler with CRON_SECRET. */
export function assertCronAuthorized(req: Request): void {
  assertInternalAuthorized(req);
}

export async function runCron(req: Request): Promise<CronResult> {
  assertCronAuthorized(req);
  // Independent jobs: email trouble must not stop retention, and the other way round.
  const [outbox, purge, usage] = await Promise.allSettled([processOutbox({ limit: 200 }), purgeExpired(), managedThenLedger()]);
  if (outbox.status === 'rejected') throw outbox.reason;
  if (purge.status === 'rejected') throw purge.reason;
  if (usage.status === 'rejected') throw usage.reason;
  return { outbox: outbox.value, purge: purge.value, usage: { reservations_released: usage.value.released }, managed: usage.value.managed };
}

/**
 * In this order: a managed run whose lease ran out is closed with its own
 * reason first; the ledger's sweep then releases only what nothing else
 * accounted for. Closing leases happens whether or not the managed execution
 * gate is open (shutting the gate must not strand a reservation); so does
 * closing probes nobody answered. Re-checking verifications asks a DNS
 * resolver and stores probes for the executor, so it happens only while the
 * gate is open. Nothing here sends a request to a customer's host.
 */
async function managedThenLedger(): Promise<{ released: number; managed: CronResult['managed'] }> {
  const swept = await sweepManagedRuns();
  const probesExpired = await sweepProbes();
  const rechecked = managedExecutionEnabled(process.env) ? await recheckDueDestinations() : { checked: 0, revoked: 0, probes_queued: 0 };
  const released = await releaseExpiredReservations();
  return { released, managed: { ...swept, destinations_rechecked: rechecked.checked, destinations_revoked: rechecked.revoked, probes_queued: rechecked.probes_queued, probes_expired: probesExpired } };
}
