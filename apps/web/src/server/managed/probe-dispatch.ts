/**
 * Verification probes, the executor-facing half: hand-out in a poll response,
 * the signed result, and the sweep that closes what nobody answered.
 *
 * HAND-OUT. Only to an executor whose poll — signed, fresh, single-use — names
 * the `probe` capability. A probe is signed at the moment it is handed out,
 * under its own context (`parity-executor/probe/v1`: a probe is never a job),
 * is valid for a minute, and is handed out once. It names the organisation,
 * the exact origin and the challenge, and holds the digest of the token.
 * There is no credential in it and no field one could be put in.
 *
 * RESULT. Authenticated twice, like a run's result: the request signature,
 * and the envelope inside it under `parity-executor/probe-result/v1`. The
 * message is parsed STRICTLY: the fields that say what happened are
 * `answered`, `matched`, `address` and `failure`, and a message that carries
 * anything else (a status code, a header, a body) is refused whole. It must
 * repeat the probe's id, organisation, executor, nonce, origin and challenge;
 * a result that differs in any of them is not this probe's result and changes
 * nothing. Idempotent by probe id and nonce: the first valid delivery is
 * applied, every later one is acknowledged and changes nothing.
 *
 * WHAT A RESULT CAN DO. Nothing but this decides the state of an HTTP-method
 * verification: `matched` verifies or extends (after the row's own standing,
 * the token's binding and its expiry are examined again, and only if the
 * address the executor reports connecting to is public by this application's
 * own rules); a definite failure leaves a pending challenge pending and
 * revokes a verification; anything that proves nothing changes nothing.
 * A result whose fields contradict each other proves nothing.
 *
 * The control plane sends no request anywhere in any of this.
 */
import { z } from 'zod';
import { recordAudit } from '../audit.ts';
import { exec, maybeOne, query, tx } from '../db.ts';
import { config } from '../env.ts';
import { classifyAnswer, parseBlocks } from './address-policy.ts';
import type { ExecutorKeys } from './executor-config.ts';
import { CHALLENGE_HTTP_PATH, originUrl } from './hosts.ts';
import type { ProbeRow } from './probes.ts';
import { applyOutcome, standing, type CheckOutcome, type Checker, type DestinationRow } from './verification.ts';
import { PROBE_CAPABILITY, PROBE_FAILURES, PROBE_MAX_BODY_BYTES, PROBE_TIMEOUT_MS, PROBE_VERSION, probePayload, sha256Hex, signEnvelope, utf8, type Envelope, type WireProbeResult } from './wire.ts';

/** After a probe's validity: the request itself, and the delivery of its result. */
const LEASE_MARGIN_MS = 30_000;

const urlOf = (probe: Pick<ProbeRow, 'host' | 'port' | 'challenge_id'>): string => `${originUrl({ scheme: 'https', host: probe.host, port: probe.port })}${CHALLENGE_HTTP_PATH}${probe.challenge_id}`;

const checkerOf = (probe: Pick<ProbeRow, 'requested_by'>): Checker => (probe.requested_by ? { kind: 'user', userId: probe.requested_by, actor: { userId: probe.requested_by }, ip: null } : { kind: 'system' });

interface Closing {
  status: 'completed' | 'expired';
  /** What to tell the destination, or null to tell it nothing (the probe is no longer about its challenge). */
  outcome: CheckOutcome | null;
  code: string;
  result?: Pick<WireProbeResult, 'answered' | 'matched' | 'address' | 'failure'>;
}

/**
 * Ends a probe and applies what it found to its destination, together. Call
 * inside `tx` with the probe row locked.
 */
async function closeProbe(probe: ProbeRow, closing: Closing, now: number): Promise<{ outcome: ProbeRow['outcome']; code: string }> {
  let outcome: ProbeRow['outcome'] = 'discarded';
  let code = closing.code;
  if (closing.outcome) {
    const applied = await applyOutcome({ id: probe.destination_id, orgId: probe.org_id, challengeId: probe.challenge_id, tokenSha256: probe.expected_body_sha256 }, closing.outcome, checkerOf(probe), now);
    if (applied) {
      outcome = applied.outcome.outcome;
      if (applied.outcome.outcome !== closing.outcome.outcome) code = ('code' in applied.outcome && applied.outcome.code) || code;
    } else {
      code = 'destination_changed';
    }
  }
  await exec(
    `UPDATE parity.managed_probes
        SET status = $2, outcome = $3, outcome_code = $4, result_received_at = $5, answered = $6, matched = $7, address = $8, failure = $9, finished_at = $10, updated_at = $10
      WHERE id = $1`,
    [probe.id, closing.status, outcome, code.slice(0, 64), closing.result ? now : null, closing.result?.answered ?? null, closing.result?.matched ?? null, closing.result?.address?.slice(0, 64) ?? null, closing.result?.failure ?? null, now],
  );
  return { outcome, code };
}

const noAnswer = (detail: string, code: string): CheckOutcome => ({ outcome: 'unavailable', detail, code });

// ---- hand-out -------------------------------------------------------------------------------------

/**
 * Probes for this poll. Call inside the poll's transaction. Nothing is handed
 * to an executor that did not say, in this poll, that it carries out probes:
 * the probe would be lost and its answer never come.
 */
export async function collectProbes(keys: ExecutorKeys, poll: { capabilities: readonly string[] }, issuedAt: number, now: number): Promise<Envelope[]> {
  if (!poll.capabilities.includes(PROBE_CAPABILITY)) return [];
  const envelopes: Envelope[] = [];
  const queued = await query<ProbeRow>(
    `SELECT * FROM parity.managed_probes WHERE executor_id = $1 AND status = 'queued' ORDER BY created_at, id LIMIT $2 FOR UPDATE SKIP LOCKED`,
    [keys.executorId, config.managed.maxProbesPerPoll],
  );
  for (const probe of queued) {
    if (probe.queue_expires_at <= now) {
      await closeProbe(probe, { status: 'expired', outcome: noAnswer('No executor collected the check in time. Nothing was sent.', 'not_collected'), code: 'not_collected' }, now);
      continue;
    }
    // The last moment this side can look: the destination must still hold the challenge the probe is for, in good standing.
    const destination = await maybeOne<DestinationRow>('SELECT * FROM parity.managed_destinations WHERE id = $1 AND org_id = $2', [probe.destination_id, probe.org_id]);
    if (!destination || destination.status === 'revoked' || destination.challenge_id !== probe.challenge_id || destination.host !== probe.host || destination.port !== probe.port || destination.scheme !== 'https') {
      await closeProbe(probe, { status: 'completed', outcome: null, code: 'destination_changed' }, now);
      continue;
    }
    const problem = standing(destination);
    if (problem) {
      await closeProbe(probe, { status: 'completed', outcome: problem, code: 'code' in problem && problem.code ? problem.code : 'refused' }, now);
      continue;
    }
    const ttl = config.managed.probeTtlSeconds;
    const payload = probePayload({
      version: PROBE_VERSION,
      probe_id: probe.id,
      tenant_id: probe.org_id,
      executor_id: keys.executorId,
      issued_at: issuedAt,
      expires_at: issuedAt + ttl,
      nonce: probe.nonce,
      origin: { scheme: 'https', host: probe.host, port: probe.port },
      challenge_id: probe.challenge_id,
      expected_body_sha256: probe.expected_body_sha256,
      timeout_ms: PROBE_TIMEOUT_MS,
      max_body_bytes: PROBE_MAX_BODY_BYTES,
    });
    const envelope = signEnvelope('probe', payload, keys.dispatchSeed);
    const lease = now + ttl * 1000 + PROBE_TIMEOUT_MS + LEASE_MARGIN_MS;
    await exec(
      `UPDATE parity.managed_probes
          SET status = 'dispatched', handed_out_at = $2, probe_issued_at = $3, probe_expires_at = $4, payload_sha256 = $5, dispatch_key_id = $6, lease_expires_at = $7, updated_at = $2
        WHERE id = $1 AND status = 'queued'`,
      [probe.id, now, issuedAt * 1000, (issuedAt + ttl) * 1000, sha256Hex(utf8(envelope.payload)), envelope.key_id, lease],
    );
    await recordAudit({ orgId: probe.org_id, action: 'managed.destination.probe_dispatched', targetType: 'managed_destination', targetId: probe.destination_id, metadata: { probe_id: probe.id, executor_id: keys.executorId }, at: now });
    envelopes.push(envelope);
  }
  return envelopes;
}

// ---- the result -----------------------------------------------------------------------------------

const wireId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** Strict: a result with any other field is not a probe result. */
export const probeResultSchema = z
  .object({
    kind: z.literal('probe_result'),
    version: z.literal(1),
    probe_id: wireId,
    tenant_id: wireId,
    executor_id: wireId,
    nonce: z.string().min(16).max(128),
    origin: z.object({ scheme: z.literal('https'), host: z.string().min(1).max(253), port: z.number().int().min(1).max(65535) }).strict(),
    challenge_id: z.string().regex(/^[0-9a-f]{32}$/),
    answered: z.boolean(),
    matched: z.boolean(),
    address: z.string().min(2).max(64).nullable(),
    failure: z.enum(PROBE_FAILURES),
  })
  .strict();

const ANSWERED_FAILURES: ReadonlySet<string> = new Set(['redirect', 'http_status', 'content_type', 'body_too_large', 'token_mismatch']);

/** What a signed result means for the verification. Pure. A result that contradicts itself proves nothing. */
export function outcomeOfProbeResult(result: Pick<WireProbeResult, 'answered' | 'matched' | 'address' | 'failure'>, probe: Pick<ProbeRow, 'host' | 'port' | 'challenge_id'>, denyCidrs: readonly string[]): CheckOutcome {
  const url = urlOf(probe);
  const inconsistent = noAnswer('The executor\'s answer was not consistent. Nothing was concluded from it.', 'inconsistent_result');
  const mismatch = (code: string, detail: string): CheckOutcome => ({ outcome: 'mismatch', code, detail });
  if (result.matched) {
    if (!result.answered || result.failure !== 'none' || result.address === null) return inconsistent;
    // The executor validated this address; this application looks at it once more with its own copy of the rule.
    let denied: ReturnType<typeof parseBlocks>;
    try {
      denied = parseBlocks(denyCidrs);
    } catch {
      return noAnswer('This service is misconfigured (its refused address blocks cannot be read).', 'misconfigured');
    }
    if (!classifyAnswer([result.address], denied).public) return noAnswer('The executor reported a connection to an address that is not on the public internet. Nothing was concluded from it.', 'reported_address_not_public');
    return { outcome: 'verified' };
  }
  if (result.failure === 'none') return inconsistent;
  if (ANSWERED_FAILURES.has(result.failure) !== result.answered) return inconsistent;
  switch (result.failure) {
    case 'destination_refused':
      return mismatch('host_refused', `${probe.host} is not a host a managed run may be sent to.`);
    case 'no_address':
      return mismatch('no_address', `${probe.host} does not resolve to any address.`);
    case 'address_not_public':
      return mismatch('address_not_public', `${probe.host} resolves to an address that is not on the public internet.`);
    case 'redirect':
      return mismatch('redirect', `${url} answered with a redirect. Redirects are never followed: serve the token at that exact address.`);
    case 'http_status':
      return mismatch('http_status', `${url} did not answer 200.`);
    case 'content_type':
      return mismatch('content_type', `${url} must be served as text/plain.`);
    case 'body_too_large':
    case 'token_mismatch':
      return mismatch('token_mismatch', `${url} did not answer with this workspace's token.`);
    case 'dns_unavailable':
      return noAnswer(`The addresses of ${probe.host} could not be looked up.`, 'dns_unavailable');
    case 'connect':
    case 'tls':
    case 'timeout':
      return noAnswer(`${url} could not be fetched: the host did not answer over TLS within the time allowed.`, result.failure);
    default:
      return noAnswer('The executor could not carry out the check.', 'executor');
  }
}

export type ProbeAck = { accepted: boolean; duplicate?: boolean; reason?: string };

/** Applies one signed, parsed probe result. The envelope's signature was verified by the caller. */
export async function acceptProbeResult(result: z.infer<typeof probeResultSchema>, keys: ExecutorKeys, now: number): Promise<ProbeAck> {
  if (result.executor_id !== keys.executorId) return { accepted: false, reason: 'executor_mismatch' };
  return tx(async () => {
    const probe = await maybeOne<ProbeRow>('SELECT * FROM parity.managed_probes WHERE id = $1 FOR UPDATE', [result.probe_id]);
    if (!probe) return { accepted: false, reason: 'unknown_probe' };
    // Everything the probe was bound to must come back unchanged: the organisation, the nonce, the exact origin, the challenge.
    const bound =
      probe.org_id === result.tenant_id &&
      probe.nonce === result.nonce &&
      probe.executor_id === result.executor_id &&
      probe.host === result.origin.host &&
      probe.port === result.origin.port &&
      probe.challenge_id === result.challenge_id;
    if (!bound) {
      await recordAudit({ orgId: probe.org_id, action: 'managed.destination.probe_result_ignored', targetType: 'managed_destination', targetId: probe.destination_id, metadata: { probe_id: probe.id, reason: 'binding_mismatch' }, at: now });
      return { accepted: false, reason: 'mismatch' };
    }
    if (probe.status === 'completed') return probe.result_received_at !== null ? { accepted: true, duplicate: true } : { accepted: false, reason: 'probe_already_closed' };
    if (probe.status !== 'dispatched') return { accepted: false, reason: probe.status === 'expired' ? 'probe_already_closed' : 'not_dispatched' };

    const outcome = outcomeOfProbeResult(result, probe, config.managed.denyCidrs);
    const closed = await closeProbe(probe, { status: 'completed', outcome, code: 'code' in outcome && outcome.code ? outcome.code : outcome.outcome, result }, now);
    if (closed.code === 'reported_address_not_public' || closed.code === 'inconsistent_result') {
      // Somebody should look: a correct executor never sends either.
      await recordAudit({ orgId: probe.org_id, action: 'managed.destination.probe_anomaly', targetType: 'managed_destination', targetId: probe.destination_id, metadata: { probe_id: probe.id, code: closed.code }, at: now });
    }
    return { accepted: true, duplicate: false };
  });
}

/** The executor would not accept a probe we handed out (expired, replayed, a key it does not trust). It proves nothing. */
export async function rejectProbe(payloadSha256: string, executorId: string, code: string, now: number): Promise<boolean> {
  return tx(async () => {
    const probe = await maybeOne<ProbeRow>(`SELECT * FROM parity.managed_probes WHERE payload_sha256 = $1 AND executor_id = $2 AND status = 'dispatched' FOR UPDATE`, [payloadSha256, executorId]);
    if (!probe) return false;
    await closeProbe(probe, { status: 'expired', outcome: noAnswer(`The executor rejected the check (${code.slice(0, 40)}). Nothing was sent.`, 'rejected'), code: 'rejected' }, now);
    return true;
  });
}

// ---- the sweep ------------------------------------------------------------------------------------

/**
 * Closes probes nobody collected or nobody answered. They prove nothing: the
 * destination is told "could not be checked", which neither extends nor
 * revokes. Runs whether or not the gate is open; it sends nothing.
 */
export async function sweepProbes(now = Date.now(), limit = 100): Promise<number> {
  const stale = await query<{ id: string }>(
    `SELECT id FROM parity.managed_probes
      WHERE (status = 'queued' AND queue_expires_at < $1) OR (status = 'dispatched' AND lease_expires_at < $1)
      ORDER BY created_at LIMIT $2`,
    [now, limit],
  );
  let closed = 0;
  for (const { id } of stale) {
    await tx(async () => {
      const probe = await maybeOne<ProbeRow>(`SELECT * FROM parity.managed_probes WHERE id = $1 AND status IN ('queued', 'dispatched') FOR UPDATE`, [id]);
      if (!probe) return;
      const collected = probe.status === 'dispatched';
      const code = collected ? 'no_result' : 'not_collected';
      await closeProbe(probe, { status: 'expired', outcome: noAnswer(collected ? 'The executor did not answer the check in time.' : 'No executor collected the check in time. Nothing was sent.', code), code }, now);
      closed++;
    });
  }
  return closed;
}
