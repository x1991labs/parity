/**
 * Verification probes: the record, and asking for one.
 *
 * THIS APPLICATION SENDS NOTHING TO A HOST A CUSTOMER NAMED. The well-known
 * HTTP check of a destination is carried out by the executor, behind the
 * same egress guard as every request of a managed run: the address it
 * validates is the address it connects to, which a Worker's `fetch` cannot
 * promise (MANAGED_EXECUTION.md §5.3). There is no HTTP client for customer
 * hosts in this application to fall back to; tests/managed-boundary.test.ts
 * fails if one appears.
 *
 * A probe is a row here, then a signed message in a poll response
 * (probe-dispatch.ts), then a signed result. It is bound to one organisation,
 * one exact origin and one challenge, carries no credential, and is handed
 * only to an executor that said, in a signed poll, that it can carry out
 * probes (`crates/parity-executor` does: `probe.rs`). While no such executor
 * is connected the HTTP method verifies nothing anywhere: asking answers 503
 * `verification_probe_unavailable` before anything is stored or counted.
 *
 * A PROBE IS NEVER BILLED (owner, 29 November 2026: "Do not charge customers
 * for destination ownership verification"). Nothing in this module or in
 * probe-dispatch.ts imports the usage ledger; a probe reserves nothing, holds
 * nothing and writes no ledger entry, whatever its outcome
 * (tests/managed-probes.test.ts pins both).
 */
import { createHash } from 'node:crypto';
import { exec, maybeOne } from '../db.ts';
import { config } from '../env.ts';
import { HttpError } from '../errors.ts';
import { executorKeys } from './executor-config.ts';
import { PROBE_CAPABILITY, randomHex, type ProbeFailure } from './wire.ts';

export interface ProbeRow {
  id: string;
  org_id: string;
  destination_id: string;
  scheme: 'https';
  host: string;
  port: number;
  challenge_id: string;
  expected_body_sha256: string;
  status: 'queued' | 'dispatched' | 'completed' | 'expired';
  requested_by: string | null;
  executor_id: string;
  nonce: string;
  queue_expires_at: number;
  handed_out_at: number | null;
  probe_issued_at: number | null;
  probe_expires_at: number | null;
  payload_sha256: string | null;
  dispatch_key_id: string | null;
  lease_expires_at: number | null;
  result_received_at: number | null;
  answered: boolean | null;
  matched: boolean | null;
  address: string | null;
  failure: ProbeFailure | null;
  outcome: 'verified' | 'mismatch' | 'unavailable' | 'discarded' | null;
  outcome_code: string;
  finished_at: number | null;
  created_at: number;
  updated_at: number;
}

/** What the executor is given to compare the body with: the token's digest, never the token. */
export const tokenDigest = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

/** An executor that has not polled for this long is not counted on to carry out a probe. */
const freshnessMs = (): number => (config.managed.pollMaxHoldSeconds + 60) * 1000;

/**
 * The executor that can carry out a probe right now, or null. "Can" is what
 * the executor itself said in its last signed poll, and only if that poll is
 * recent: nothing in this application's configuration can turn probes on.
 * Throws 503 `managed_execution_unconfigured` when no executor is configured.
 */
export async function probeExecutor(now: number): Promise<string | null> {
  const { executorId } = executorKeys();
  const row = await maybeOne<{ last_poll_at: number; capabilities: unknown }>('SELECT last_poll_at, capabilities FROM parity.managed_executors WHERE executor_id = $1', [executorId]);
  if (!row || row.last_poll_at < now - freshnessMs()) return null;
  return Array.isArray(row.capabilities) && row.capabilities.includes(PROBE_CAPABILITY) ? executorId : null;
}

export const probeUnavailable = (): HttpError =>
  new HttpError(
    503,
    'verification_probe_unavailable',
    'The well-known HTTP check is carried out by the managed-execution executor, and no executor that can carry it out is connected. Nothing was sent and nothing was counted. Verify with the DNS record instead, or try again later.',
  );

/** The probe in flight for a destination, if there is one. */
export const openProbe = (orgId: string, destinationId: string): Promise<ProbeRow | undefined> =>
  maybeOne<ProbeRow>(`SELECT * FROM parity.managed_probes WHERE destination_id = $1 AND org_id = $2 AND status IN ('queued', 'dispatched')`, [destinationId, orgId]);

export interface ProbeRequest {
  orgId: string;
  destinationId: string;
  host: string;
  port: number;
  challengeId: string;
  token: string;
  /** The person who asked; null for the periodic re-check. */
  requestedBy: string | null;
  executorId: string;
}

/**
 * Stores a probe for the executor to collect. One in flight per destination:
 * when one is already open, that one is returned and nothing is added.
 */
export async function enqueueProbe(input: ProbeRequest, now: number): Promise<{ probe: ProbeRow; created: boolean }> {
  const inserted = await maybeOne<ProbeRow>(
    `INSERT INTO parity.managed_probes (id, org_id, destination_id, scheme, host, port, challenge_id, expected_body_sha256, status, requested_by, executor_id, nonce,
                                        queue_expires_at, created_at, updated_at)
     VALUES ($1, $2, $3, 'https', $4, $5, $6, $7, 'queued', $8, $9, $10, $11, $12, $12)
     ON CONFLICT DO NOTHING RETURNING *`,
    [`prb_${randomHex(12)}`, input.orgId, input.destinationId, input.host, input.port, input.challengeId, tokenDigest(input.token), input.requestedBy, input.executorId, randomHex(16), now + config.managed.probeQueueTtlSeconds * 1000, now],
  );
  if (inserted) return { probe: inserted, created: true };
  const existing = await openProbe(input.orgId, input.destinationId);
  if (!existing) throw new HttpError(409, 'destination_changed', 'This destination changed while it was being checked. Try again.');
  return { probe: existing, created: false };
}

/**
 * Closes the probe in flight for a destination whose challenge it no longer
 * serves (revoked, or replaced by a new challenge). A queued one is then never
 * handed out; the answer to one already handed out is no longer accepted.
 */
export const discardOpenProbes = (orgId: string, destinationId: string, code: 'destination_revoked' | 'challenge_replaced', now: number): Promise<number> =>
  exec(
    `UPDATE parity.managed_probes SET status = 'completed', outcome = 'discarded', outcome_code = $3, finished_at = $4, updated_at = $4
      WHERE destination_id = $1 AND org_id = $2 AND status IN ('queued', 'dispatched')`,
    [destinationId, orgId, code, now],
  );
