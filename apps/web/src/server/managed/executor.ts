/**
 * The control plane's half of the executor's outbound-polling protocol
 * (infra/executor/ARCHITECTURE.md §2; crates/parity-executor `control.rs`).
 * The executor opens every connection. It is never called.
 *
 *   POST …/v1/executor/poll      → 200 { jobs: [envelope], cancels: [envelope] } | 204
 *   POST …/v1/executor/progress  → 200
 *   POST …/v1/executor/results   → 200 (a result envelope, or the rejection of a dispatch)
 *   POST …/v1/executor/probe-results → 200 (the result of a verification probe; probe-dispatch.ts)
 *
 * A poll response also carries `probes` (signed verification probes), but only
 * for an executor whose poll names the `probe` capability, as the crate's
 * does (infra/executor/ARCHITECTURE.md §9). An executor that does not name
 * it is answered without a `probes` key and is handed none.
 *
 * AUTHENTICATION. Every request carries the executor's name and an Ed25519
 * signature over the method, the PROTOCOL path (`/v1/executor/poll`, whatever
 * prefix this application serves it under) and the exact body bytes. Polls
 * and progress reports carry a timestamp and a nonce in the body: a request
 * more than a minute from this server's clock, or a nonce already seen, is
 * refused. A result is authenticated twice (the request, and the result
 * envelope inside it) and is idempotent instead of fresh: see below.
 *
 * HAND-OUT. A job is signed at the moment it is handed out, never before:
 * `issued_at` is the later of this server's clock and the poll's own
 * timestamp, so it can never precede the executor's start on the executor's
 * own clock. The same statement marks the run `dispatched` and starts its
 * LEASE: job validity + maximum duration + a margin. A job is handed out
 * once. No result within the lease → the run failed, the failure is ours,
 * it is settled at zero (runs.ts::sweepManagedRuns).
 *
 * THE POLL IS HELD. The executor sends its next poll the moment one returns;
 * it has no delay of its own. An empty answer is therefore only given after
 * holding the request for the `wait_s` the executor asked for (capped), while
 * looking for work every second. Answering at once would be a busy loop.
 * A held poll whose client has disconnected stops looking: see handlePoll.
 *
 * RESULTS ARE IDEMPOTENT, keyed by job id and nonce. The first result for a
 * dispatched run stores the report, settles the ledger and ends the run in
 * one transaction; every later delivery of it is acknowledged and changes
 * nothing. A result that names another tenant, another nonce or an unknown
 * job is acknowledged (the executor must not retry it for fifteen minutes)
 * and ignored.
 *
 * THE KILL SWITCH stops hand-out with the next poll: cancellations are still
 * delivered and results are still accepted, so what is in flight can end and
 * be settled.
 */
import { z } from 'zod';
import type { ProjectRow } from '../access.ts';
import { rateLimit } from '../adapters/ratelimit/index.ts';
import { recordAudit } from '../audit.ts';
import { exec, jsonb, maybeOne, query, tx } from '../db.ts';
import { config } from '../env.ts';
import { HttpError, rateLimited } from '../errors.ts';
import { appOrigin, clientIp, json, readBody } from '../http.ts';
import { ingestReport } from '../ingest.ts';
import { loadOrg } from '../platform.ts';
import { PARITY_PRODUCT, settleUsage } from '../usage-ledger.ts';
import { executorKeys, type ExecutorKeys } from './executor-config.ts';
import { acceptProbeResult, collectProbes, probeResultSchema, rejectProbe } from './probe-dispatch.ts';
import { assertManagedExecution } from './gate.ts';
import { STOP_GRACE_MS, TERMINAL, finishWithoutResult, killSwitch, type ManagedRunRow } from './runs.ts';
import { destinationStillVerified } from './verification.ts';
import {
  CLOCK_LEEWAY_S,
  EXECUTOR_PATH,
  JOB_VERSION,
  MAX_PAYLOAD_BYTES,
  PROBE_CAPABILITY,
  SHARE_LEVELS,
  cancelPayload,
  fromUtf8,
  jobPayload,
  openEnvelope,
  sha256Hex,
  signEnvelope,
  utf8,
  verifyRequest,
  type Envelope,
  type WireDestination,
  type WireShare,
} from './wire.ts';

const POLL_BODY_BYTES = 64 * 1024;
/** A signed cancellation is valid this long; it is sent again if the run is still going. */
const CANCEL_TTL_S = 60;
const CANCEL_RESEND_MS = 10_000;
/** A nonce is remembered a little longer than the window in which its request is accepted. */
const NONCE_TTL_MS = (2 * CLOCK_LEEWAY_S + 30) * 1000;

const unauthenticated = (code = 'executor_unauthenticated', extra: Record<string, unknown> = {}): HttpError => new HttpError(401, code, 'This request is not from the executor.', extra);

// ---- authentication ------------------------------------------------------------------------------

interface ExecutorRequest {
  keys: ExecutorKeys;
  body: Uint8Array;
}

/**
 * Gate, configuration, then the signature over the exact body. `path` is the
 * protocol path the executor signed, not this request's URL.
 */
async function authenticate(req: Request, path: string, maxBytes: number): Promise<ExecutorRequest> {
  assertManagedExecution();
  const keys = executorKeys();
  const body = new Uint8Array(await readBody(req, maxBytes));
  const authentic =
    req.headers.get('x-parity-executor') === keys.executorId &&
    verifyRequest({ method: 'POST', path, body, keyId: req.headers.get('x-parity-key-id'), signature: req.headers.get('x-parity-signature') }, keys.signingPublicKeys);
  if (!authentic) {
    // A brake on guessing; a valid executor never reaches it.
    const guess = await rateLimit({ limiter: 'auth', key: `executor:${clientIp(req) ?? 'unknown'}`, capacity: 60, perMs: 60_000 });
    if (!guess.allowed) throw rateLimited(guess.retryAfter);
    throw unauthenticated();
  }
  return { keys, body };
}

function parseBody<T>(schema: z.ZodType<T>, bytes: Uint8Array): T {
  let value: unknown;
  try {
    value = JSON.parse(fromUtf8(bytes));
  } catch {
    throw new HttpError(400, 'invalid_request', 'The body is not valid JSON.');
  }
  const parsed = schema.safeParse(value);
  // No detail: the body is the executor's and may name a tenant.
  if (!parsed.success) throw new HttpError(400, 'invalid_request', 'The body is not a well-formed executor message.');
  return parsed.data;
}

/**
 * Refuses a request whose timestamp is more than the leeway from this clock,
 * or whose nonce was already used. The error names both clocks: a skewed
 * executor is an operational fault somebody has to be able to see.
 */
async function assertFresh(executorId: string, sentAt: number, nonce: string, now: number): Promise<void> {
  const nowS = Math.floor(now / 1000);
  if (Math.abs(sentAt - nowS) > CLOCK_LEEWAY_S) throw unauthenticated('stale_request', { server_time: nowS, sent_at: sentAt, tolerance_s: CLOCK_LEEWAY_S });
  const inserted = await exec('INSERT INTO parity.managed_executor_nonces (executor_id, nonce, expires_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [executorId, nonce, now + NONCE_TTL_MS]);
  if (inserted === 0) throw unauthenticated('replayed_request');
}

const wireId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const stamp = { executor_id: wireId, sent_at: z.number().int().nonnegative(), nonce: z.string().min(8).max(128) };

// ---- poll ---------------------------------------------------------------------------------------------

const pollSchema = z.object({
  ...stamp,
  free_slots: z.number().int().min(0).max(1_000),
  active: z.array(wireId).max(1_000).default([]),
  wait_s: z.number().int().min(0).max(3_600).default(0),
  version: z.string().max(64).default(''),
  /** What this executor can do besides runs. `probe`: verification probes. Absent from an executor that predates them. */
  capabilities: z.array(z.string().regex(/^[a-z0-9_-]{1,32}$/)).max(16).default([]),
});
type Poll = z.infer<typeof pollSchema>;

interface Work {
  jobs: Envelope[];
  cancels: Envelope[];
  /** Verification probes. Only ever non-empty for an executor that named the capability in this poll. */
  probes: Envelope[];
}

/** One look for work, in one transaction: what is handed out is marked handed out, or nothing is. */
async function collectWork(keys: ExecutorKeys, poll: Poll, now: number): Promise<Work> {
  const nowS = Math.floor(now / 1000);
  // Never earlier than the executor's own clock at the time it asked (see the header comment).
  const issuedAt = Math.max(nowS, poll.sent_at);
  return tx(async () => {
    const work: Work = { jobs: [], cancels: [], probes: [] };

    const toCancel = await query<{ id: string }>(
      `SELECT id FROM parity.managed_runs
        WHERE executor_id = $1 AND status = 'dispatched' AND cancel_requested_at IS NOT NULL AND (cancel_sent_at IS NULL OR cancel_sent_at < $2)
        ORDER BY cancel_requested_at LIMIT 50 FOR UPDATE SKIP LOCKED`,
      [keys.executorId, now - CANCEL_RESEND_MS],
    );
    for (const { id } of toCancel) {
      work.cancels.push(signEnvelope('cancel', cancelPayload({ version: JOB_VERSION, job_id: id, executor_id: keys.executorId, issued_at: issuedAt, expires_at: issuedAt + CANCEL_TTL_S }), keys.dispatchSeed));
      await exec('UPDATE parity.managed_runs SET cancel_sent_at = $2, updated_at = $2 WHERE id = $1', [id, now]);
    }

    // The kill switch stops everything that makes the executor send a request: runs and probes alike.
    if ((await killSwitch()).paused) return work;
    // A probe is one small request and takes no run slot.
    work.probes = await collectProbes(keys, poll, issuedAt, now);

    const room = Math.min(poll.free_slots, config.managed.maxJobsPerPoll);
    if (room <= 0) return work;

    const queued = await query<ManagedRunRow>(
      `SELECT * FROM parity.managed_runs WHERE executor_id = $1 AND status = 'queued' ORDER BY created_at, id LIMIT $2 FOR UPDATE SKIP LOCKED`,
      [keys.executorId, room],
    );
    for (const run of queued) {
      if (run.queue_expires_at <= now) {
        await finishWithoutResult(run, { status: 'failed', failureClass: 'platform', reason: 'no executor collected the run in time; nothing was run', close: 'release' }, now);
        continue;
      }
      // Verification is checked again at the last moment the control plane can: a revocation since admission stops the run here.
      const destinations: WireDestination[] = [];
      let problem: string | null = null;
      for (const [id, origin] of [[run.baseline_destination_id, run.baseline_origin], [run.candidate_destination_id, run.candidate_origin]] as const) {
        const checked = await destinationStillVerified(run.org_id, id, origin, now);
        if ('problem' in checked) {
          problem = checked.problem;
          break;
        }
        const d = checked.row;
        if (!destinations.some((seen) => seen.scheme === d.scheme && seen.host === d.host && seen.port === d.port)) {
          // The moment the authorisation ends (hours for a shared-platform name): the executor refuses requests from then on.
          destinations.push({ scheme: d.scheme, host: d.host, port: d.port, verified_until: Math.floor(checked.until / 1000), method: d.method });
        }
      }
      if (problem) {
        await finishWithoutResult(run, { status: 'refused', failureClass: 'customer', reason: `not dispatched: ${problem}; nothing was run`, close: 'release' }, now);
        continue;
      }
      const jobTtl = config.managed.jobTtlSeconds;
      const payload = jobPayload({
        version: JOB_VERSION,
        job_id: run.id,
        tenant_id: run.org_id,
        executor_id: keys.executorId,
        issued_at: issuedAt,
        expires_at: issuedAt + jobTtl,
        nonce: run.nonce,
        destinations,
        limits: run.limits,
        allow_mutations: false,
        // What the run asked for at admission (differences unless it said otherwise). The executor
        // reduces the report to it before the report leaves the run process.
        share: run.share,
        plan: run.plan,
        ...(run.sealed_credentials ? { sealed_credentials: run.sealed_credentials } : {}),
      });
      if (payload.length > MAX_PAYLOAD_BYTES) {
        await finishWithoutResult(run, { status: 'failed', failureClass: 'platform', reason: 'the job is larger than an executor accepts; nothing was run', close: 'release' }, now);
        continue;
      }
      const envelope = signEnvelope('job', payload, keys.dispatchSeed);
      const lease = now + jobTtl * 1000 + run.max_duration_ms + STOP_GRACE_MS + config.managed.leaseMarginSeconds * 1000;
      await exec(
        `UPDATE parity.managed_runs
            SET status = 'dispatched', handed_out_at = $2, job_issued_at = $3, job_expires_at = $4, job_payload_sha256 = $5, dispatch_key_id = $6, lease_expires_at = $7, updated_at = $2
          WHERE id = $1 AND status = 'queued'`,
        [run.id, now, issuedAt * 1000, (issuedAt + jobTtl) * 1000, sha256Hex(utf8(envelope.payload)), envelope.key_id, lease],
      );
      await recordAudit({ orgId: run.org_id, projectId: run.project_id, action: 'managed.run.dispatched', targetType: 'managed_run', targetId: run.id, metadata: { executor_id: keys.executorId, lease_expires_at: new Date(lease).toISOString(), queued_ms: now - run.created_at }, at: now });
      work.jobs.push(envelope);
    }
    return work;
  });
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function handlePoll(req: Request, now: () => number = Date.now): Promise<Response> {
  const { keys, body } = await authenticate(req, EXECUTOR_PATH.poll, POLL_BODY_BYTES);
  const poll = parseBody(pollSchema, body);
  if (poll.executor_id !== keys.executorId) throw unauthenticated();
  const received = now();
  await assertFresh(keys.executorId, poll.sent_at, poll.nonce, received);
  await exec(
    `INSERT INTO parity.managed_executors (executor_id, last_poll_at, clock_skew_s, version, free_slots, active, capabilities, updated_at) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $2)
     ON CONFLICT (executor_id) DO UPDATE SET last_poll_at = EXCLUDED.last_poll_at, clock_skew_s = EXCLUDED.clock_skew_s, version = EXCLUDED.version,
                                             free_slots = EXCLUDED.free_slots, active = EXCLUDED.active, capabilities = EXCLUDED.capabilities, updated_at = EXCLUDED.updated_at`,
    [keys.executorId, received, poll.sent_at - Math.floor(received / 1000), poll.version, poll.free_slots, JSON.stringify(poll.active.slice(0, 100)), JSON.stringify(poll.capabilities)],
  );

  const deadline = received + Math.min(poll.wait_s, config.managed.pollMaxHoldSeconds) * 1000;
  for (;;) {
    // A poll whose connection has gone is given nothing: a job handed to it would reach nobody and,
    // being handed out once, would only be noticed when its lease ran out.
    if (req.signal.aborted) return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    const work = await collectWork(keys, poll, now());
    if (work.jobs.length > 0 || work.cancels.length > 0 || work.probes.length > 0) {
      // An executor that did not name the capability is answered exactly as before: no `probes` key at all.
      return json(poll.capabilities.includes(PROBE_CAPABILITY) ? work : { jobs: work.jobs, cancels: work.cancels });
    }
    const interval = config.managed.pollIntervalMs;
    if (now() + interval > deadline) return new Response(null, { status: 204, headers: { 'Cache-Control': 'no-store' } });
    await sleep(interval);
    // The gate can be shut while a poll is held.
    assertManagedExecution();
  }
}

// ---- progress ---------------------------------------------------------------------------------------------

const progressSchema = z.object({ ...stamp, job_id: wireId, tenant_id: wireId, completed: z.number().int().min(0), total: z.number().int().min(0) });

export async function handleProgress(req: Request, now = Date.now()): Promise<Response> {
  const { keys, body } = await authenticate(req, EXECUTOR_PATH.progress, POLL_BODY_BYTES);
  const report = parseBody(progressSchema, body);
  if (report.executor_id !== keys.executorId) throw unauthenticated();
  await assertFresh(keys.executorId, report.sent_at, report.nonce, now);
  // Scoped by job, tenant and executor: a report that names another tenant updates nothing.
  const updated = await exec(
    `UPDATE parity.managed_runs SET progress_completed = $4, progress_total = $5, progress_at = $6
      WHERE id = $1 AND org_id = $2 AND executor_id = $3 AND status = 'dispatched'`,
    [report.job_id, report.tenant_id, keys.executorId, Math.min(report.completed, 2_000_000_000), Math.min(report.total, 2_000_000_000), now],
  );
  return json({ accepted: updated > 0 });
}

// ---- results ----------------------------------------------------------------------------------------------

const count = z.number().int().nonnegative();
const resultSchema = z.object({
  kind: z.literal('result'),
  version: z.literal(1),
  job_id: wireId,
  tenant_id: wireId,
  executor_id: wireId,
  nonce: z.string().min(16).max(128),
  status: z.enum(['completed', 'cancelled', 'limit_exceeded', 'refused', 'failed']),
  detail: z.string().optional(),
  limit: z.enum(['duration', 'requests', 'total_response_bytes', 'scenarios', 'verification_expired']).optional(),
  refusal: z.string().max(100).optional(),
  fault: z.enum(['none', 'job', 'executor']),
  billable: z.boolean(),
  usage: z.object({ runner_ms: count, queued_ms: count, requests: count, response_bytes: count, refused_requests: count }),
  /**
   * What the run process adds about the engine's credential check when the
   * report cannot say it: CHECK_ASKED_NOTHING. One short word; a word this
   * build does not know is read as nothing said, so that a newer executor's
   * result is not lost over it.
   */
  credential_check: z.string().max(64).optional(),
  report: z.unknown().optional(),
});
type ResultMessage = z.infer<typeof resultSchema>;

const rejectionSchema = z.object({
  kind: z.literal('rejection'),
  version: z.literal(1),
  executor_id: wireId,
  code: z.string().max(64),
  message: z.string().max(2_000),
  payload_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});

/** Refusals that mean WE dispatched something unusable (our keys, our limits), not the customer's plan. */
const PLATFORM_REFUSALS = new Set(['credentials', 'limits']);

/** A sentence of the engine's that tells the reader how to switch the check off: not available here. */
const mentionsTheSwitch = (sentence: string): boolean => /execution\.preflight|preflight:\s*false/i.test(sentence);

/** The engine's text, bounded, without any sentence about switching the check off. */
function engineDiagnostic(message: unknown): string {
  if (typeof message !== 'string') return '';
  const kept = message
    .slice(0, 2_000)
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => sentence.trim().length > 0 && !mentionsTheSwitch(sentence))
    .join(' ')
    .trim()
    .slice(0, 600);
  return kept.length > 0 && !/[.!?]$/.test(kept) ? `${kept}.` : kept;
}

const sidesOf = (value: unknown): ('baseline' | 'candidate')[] =>
  Array.isArray(value) ? (['baseline', 'candidate'] as const).filter((side) => value.includes(side)) : [];

/**
 * The engine's credential preflight stopped the run: an environment rejected
 * the credentials it was given, so no scenario was run. Read from the
 * STRUCTURE of the report (`preflight`, present only when the check stopped
 * the run, and the environments it names), which the engine redacted. Null
 * when the check stopped nothing (or there is no report).
 *
 * The reason written into the run record names the environment in this
 * application's own words and then quotes the engine's diagnostic. The
 * engine's wording, and the number and order of the requests it describes,
 * are the engine's and change with it: nothing here depends on them, except
 * that a sentence telling the reader how to switch the check off is left out,
 * because in managed execution it cannot be.
 */
export function preflightRejection(report: unknown): { rejected: ('baseline' | 'candidate')[]; message: string } | null {
  const preflight = (report as { preflight?: unknown } | null | undefined)?.preflight;
  if (!preflight || typeof preflight !== 'object') return null;
  const { rejected, message } = preflight as { rejected?: unknown; message?: unknown };
  const sides = sidesOf(rejected);
  const said = engineDiagnostic(message);
  if (sides.length === 0 && said.length === 0) return null;
  const who = sides.length === 2 ? 'both environments' : sides.length === 1 ? `the ${sides[0]} environment` : 'an environment';
  return {
    rejected: sides,
    message: `Credentials rejected by ${who} before any scenario ran.${said ? ` ${said}` : ''} In managed execution the credential preflight is mandatory; correct the credentials and start a new run.`,
  };
}

export type CredentialOutcome = 'accepted' | 'rejected' | 'not_established' | 'not_checked';
export interface CredentialCheck {
  baseline: CredentialOutcome;
  candidate: CredentialOutcome;
  /** The engine's own account of what it asked and what that does and does not show; or, for `not_checked`, this application's. */
  message: string;
}

/**
 * The word a result carries in `credential_check` when the engine ran and its
 * credential check had nothing to ask (crates/parity-executor
 * `child.rs::CredentialCheckNote::NothingToAsk`, pinned by the vectors).
 */
export const CHECK_ASKED_NOTHING = 'nothing_to_ask';

/**
 * What the record of such a run says. The setting was on and nothing was
 * checked: the engine makes its check with the plan's own reads, and only
 * with a GET that is meant to succeed, does not say which status it expects,
 * and has no setup steps and no identifier to be found first. A plan without
 * one runs its scenarios with credentials nobody checked.
 *
 * It says nothing about how far the run got: the same record is made for a
 * run that completed, one that was cancelled and one that a limit stopped
 * (credentialCheck, `executed`), so the sentence about the scenarios is true
 * of all three.
 */
export const CREDENTIALS_NOT_CHECKED =
  'The credential check asked nothing, so the credentials were not checked before the scenarios ran. The check is made with the plan\'s own reads, and no scenario in this plan is one it can use: a GET that is expected to succeed, does not pin the status it expects, and has no setup steps and no identifier to be found first. The scenarios were not held back for it, and the run is billed like any run. For the check to be made, the plan needs one such read of an operation that requires the credentials.';

/**
 * What the engine's credential check established for each environment, as
 * the report states it (`credentials`): accepted, rejected, or NOT
 * ESTABLISHED. Or NOT CHECKED, when the report states nothing and the
 * executor says the check had nothing to ask (`note`, the result's
 * `credential_check`). Null when nothing is stated by either (no report, an
 * engine that reports only rejections, a run that never reached the check).
 *
 * The rule this function exists for: nothing here ever turns into
 * `accepted`. An outcome is `accepted` only when the engine's report says
 * exactly that for that environment. A missing value, a value this build does
 * not know, and a check that reached only operations that answer anyone are
 * all `not_established`; and null means the same to a reader: nothing shows
 * that the credentials work. A run whose check stopped it is `rejected` for
 * the environments it names, whatever else the report says.
 *
 * What the engine's report states comes first: where it states an outcome or
 * a stop, a check was made, and the executor's note is not consulted. The
 * note is the executor's reading of the engine's rule
 * (`child.rs::credential_check_can_ask`), given only in the direction that is
 * certain: no scenario of the plan has the shape the check requires.
 *
 * A run whose credentials were not established, or not checked, is not
 * stopped (an API whose operations answer anyone has nothing to reject; a
 * plan with no usable read has nothing to ask with), is billed like any run,
 * and says so in its record: see `credential_check` in the run. That a plan
 * can be written so that the mandatory check asks nothing is a decision for
 * the owner, not a property to rely on (MANAGED_EXECUTION.md §14, row 30).
 */
export function credentialCheck(report: unknown, note?: unknown): CredentialCheck | null {
  const outcome = (value: unknown): CredentialOutcome => (value === 'accepted' || value === 'rejected' ? value : 'not_established');
  const stated = (report as { credentials?: unknown } | null | undefined)?.credentials;
  const stopped = (report as { preflight?: unknown } | null | undefined)?.preflight;
  const rejected = stopped && typeof stopped === 'object' ? sidesOf((stopped as { rejected?: unknown }).rejected) : [];
  if ((!stated || typeof stated !== 'object') && rejected.length === 0) {
    return note === CHECK_ASKED_NOTHING ? { baseline: 'not_checked', candidate: 'not_checked', message: CREDENTIALS_NOT_CHECKED } : null;
  }
  const { baseline, candidate, message } = (stated && typeof stated === 'object' ? stated : {}) as { baseline?: unknown; candidate?: unknown; message?: unknown };
  const said = engineDiagnostic(message) || (stopped && typeof stopped === 'object' ? engineDiagnostic((stopped as { message?: unknown }).message) : '');
  return {
    baseline: rejected.includes('baseline') ? 'rejected' : outcome(baseline),
    candidate: rejected.includes('candidate') ? 'rejected' : outcome(candidate),
    message: said,
  };
}

interface Settlement {
  status: ManagedRunRow['status'];
  failureClass: 'none' | 'customer' | 'platform';
  failureReason: string;
  /** Milliseconds passed to the ledger as execution time. 0 when nothing is billed. */
  meteredMs: number;
  bill: 'usage' | 'platform_failure' | 'never_started';
}

/** Decides what a result means for the run and for the bill. Pure. */
export function classifyResult(m: ResultMessage, run: Pick<ManagedRunRow, 'handed_out_at' | 'cancel_origin'>, now: number): Settlement {
  const detail = (m.detail ?? '').slice(0, 300);
  // The executor's clock is not ours: what it reports can never exceed the time since we handed the job out.
  const observed = Math.max(0, now - (run.handed_out_at ?? now));
  const metered = Math.min(m.usage.runner_ms, observed);
  if (m.fault === 'executor') {
    return { status: m.status === 'cancelled' ? 'cancelled' : 'failed', failureClass: 'platform', failureReason: detail || 'the executor failed', meteredMs: metered, bill: 'platform_failure' };
  }
  if (m.status === 'cancelled' && run.cancel_origin === 'operator') {
    return { status: 'cancelled', failureClass: 'platform', failureReason: 'stopped by the operator', meteredMs: metered, bill: 'platform_failure' };
  }
  if (m.status === 'failed') {
    // The executor never reports `failed` without naming itself; if it does, it is still not the customer's.
    return { status: 'failed', failureClass: 'platform', failureReason: detail || 'the run failed', meteredMs: metered, bill: 'platform_failure' };
  }
  if (m.status === 'refused' || m.fault === 'job') {
    const ours = PLATFORM_REFUSALS.has(m.refusal ?? '');
    return { status: 'refused', failureClass: ours ? 'platform' : 'customer', failureReason: detail || `the job was refused (${m.refusal ?? 'unspecified'})`, meteredMs: 0, bill: ours ? 'platform_failure' : 'never_started' };
  }
  // A run that executed and stopped for a reason that is the customer's to fix. It is billed for the
  // runner time it used, like any run, and the record says what to correct:
  //   - the credential preflight: an environment rejected the credentials, so no scenario was run;
  //   - an authorisation that ended mid-run: the executor stopped sending the moment it did.
  const rejection = m.status === 'completed' ? preflightRejection(m.report) : null;
  const expired = m.status === 'limit_exceeded' && m.limit === 'verification_expired';
  const customer = rejection
    ? { failureClass: 'customer' as const, failureReason: rejection.message }
    : expired
      ? { failureClass: 'customer' as const, failureReason: detail || 'the verification of a destination expired during the run; verify the host again and start a new run' }
      : { failureClass: 'none' as const, failureReason: '' };
  // Only a result the executor itself calls billable, with no fault, is billed.
  if (!m.billable || metered === 0) return { status: m.status, ...customer, meteredMs: 0, bill: 'never_started' };
  return { status: m.status, ...customer, meteredMs: metered, bill: 'usage' };
}

type ReportOutcome = { status: 'stored'; runId: string } | { status: 'none' } | { status: 'rejected'; detail: string };

/** The levels in order of how much of what the APIs returned each carries. */
const BREADTH: Record<WireShare, number> = { outline: 0, differences: 1, full: 2 };

/**
 * How much of what the APIs returned a report says it carries (`run.shared`,
 * written by the engine's own reduction in the run process). A report that
 * does not say, or names a level this build does not know, was reduced by
 * nobody this side can name: it is taken to carry everything.
 */
export function reportDisclosure(report: unknown): WireShare {
  const shared = (report as { run?: { shared?: unknown } } | null | undefined)?.run?.shared;
  return SHARE_LEVELS.find((level) => level === shared) ?? 'full';
}

/**
 * Stores the report through the ordinary ingestion path, so a managed run is
 * the same kind of run as an uploaded one. Idempotent by the report's own run
 * id. A report the ingestion path refuses (invalid, over a storage quota) does
 * not undo the run: the result is still recorded and settled, and the run
 * says why it has no report. A failure of the store itself is thrown, so the
 * executor delivers the result again.
 *
 * WHAT IS STORED IS DECIDED HERE. The run's level travels in the signed job
 * and the executor reduces the report to it; this is the second check, made
 * by the application that does the storing. A report that carries more than
 * the run asked for is not stored, whoever sent it: response bodies are kept
 * only for a run that asked for them by name. One that carries less is
 * stored as it is.
 */
async function storeReport(run: ManagedRunRow, report: unknown, origin: string): Promise<ReportOutcome> {
  if (report === undefined || report === null) return { status: 'none' };
  const carried = reportDisclosure(report);
  if (BREADTH[carried] > BREADTH[run.share]) {
    return { status: 'rejected', detail: `disclosure: the report carries more of what the APIs returned (${carried}) than the run asked for (${run.share}); it was not stored` };
  }
  const org = await loadOrg(run.org_id);
  const project = org ? (await maybeOne<{ project: ProjectRow }>('SELECT to_jsonb(p) AS project FROM parity.projects p WHERE p.id = $1 AND p.org_id = $2', [run.project_id, run.org_id]))?.project : undefined;
  if (!org || !project) return { status: 'rejected', detail: 'the project no longer exists' };
  try {
    const stored = await ingestReport({ tokenId: null, project, org }, report, { origin, ip: null });
    return { status: 'stored', runId: stored.body.run.id };
  } catch (err) {
    if (err instanceof HttpError && err.status < 500) return { status: 'rejected', detail: `${err.code}: ${err.message}`.slice(0, 500) };
    throw err;
  }
}

type Ack = { accepted: boolean; duplicate?: boolean; reason?: string };

async function acceptResult(m: ResultMessage, keys: ExecutorKeys, origin: string, now: number): Promise<Ack> {
  if (m.executor_id !== keys.executorId) return { accepted: false, reason: 'executor_mismatch' };
  const seen = await maybeOne<ManagedRunRow>('SELECT * FROM parity.managed_runs WHERE id = $1', [m.job_id]);
  if (!seen) return { accepted: false, reason: 'unknown_job' };
  // The tenant and the nonce are the signed job's. A result that names others is not this run's result.
  if (seen.org_id !== m.tenant_id || seen.nonce !== m.nonce || seen.executor_id !== m.executor_id) {
    await recordAudit({ orgId: seen.org_id, projectId: seen.project_id, action: 'managed.run.result_ignored', targetType: 'managed_run', targetId: seen.id, metadata: { reason: 'tenant_or_nonce_mismatch' }, at: now });
    return { accepted: false, reason: 'mismatch' };
  }
  if (TERMINAL.includes(seen.status)) return seen.result_received_at !== null ? { accepted: true, duplicate: true } : { accepted: false, reason: 'run_already_closed' };
  if (seen.status !== 'dispatched') return { accepted: false, reason: 'not_dispatched' };

  // Outside the transaction: blobs first, as in an upload. Repeating it finds the same stored run.
  const report = await storeReport(seen, m.report, origin);

  return tx(async () => {
    const run = await maybeOne<ManagedRunRow>('SELECT * FROM parity.managed_runs WHERE id = $1 AND org_id = $2 FOR UPDATE', [seen.id, seen.org_id]);
    if (!run) return { accepted: false, reason: 'unknown_job' };
    // Another delivery of the same result won the race.
    if (run.status !== 'dispatched') return run.result_received_at !== null ? { accepted: true, duplicate: true } : { accepted: false, reason: 'run_already_closed' };

    const s = classifyResult(m, run, now);
    // What the engine's credential check established, as its report states it; or, for a run that executed,
    // that the executor says it had nothing to ask. Never inferred, and never "accepted" from here.
    const executed = s.status === 'completed' || s.status === 'limit_exceeded' || s.status === 'cancelled';
    const credentials = credentialCheck(m.report, executed && m.fault === 'none' ? m.credential_check : undefined);
    const settled = await settleUsage({
      orgId: run.org_id,
      product: PARITY_PRODUCT,
      reservationId: run.reservation_id,
      // Queue time: from admission to the start of execution. Recorded, never billed.
      queuedAt: run.created_at,
      startedAt: s.bill === 'never_started' ? null : now - s.meteredMs,
      endedAt: now,
      outcome: s.bill === 'platform_failure' ? 'failed' : s.status === 'cancelled' ? 'cancelled' : 'completed',
      failure: s.bill === 'platform_failure' ? { attributableTo: 'platform', reason: s.failureReason } : null,
      actor: 'control-plane',
      now,
    });
    await exec(
      `UPDATE parity.managed_runs
          SET status = $3, result_received_at = $4, result_status = $5, result_detail = $6, limit_kind = $7, refusal = $8, fault = $9, failure_class = $10,
              failure_reason = $11, runner_ms = $12, executor_queued_ms = $13, metered_ms = $14, requests = $15, response_bytes = $16, refused_requests = $17,
              run_id = $18, report_status = $19, report_detail = $20, credential_check = $21::jsonb, sealed_credentials = NULL, finished_at = $4, updated_at = $4
        WHERE id = $1 AND org_id = $2`,
      [
        run.id, run.org_id, s.status, now, m.status, (m.detail ?? '').slice(0, 1_000), m.limit ?? null, m.refusal ?? null, m.fault, s.failureClass,
        s.failureReason, m.usage.runner_ms, m.usage.queued_ms, s.meteredMs, m.usage.requests, m.usage.response_bytes, m.usage.refused_requests,
        report.status === 'stored' ? report.runId : null, report.status, report.status === 'rejected' ? report.detail : '',
        credentials ? jsonb(credentials) : null,
      ],
    );
    await recordAudit({
      orgId: run.org_id,
      projectId: run.project_id,
      action: 'managed.run.finished',
      targetType: 'managed_run',
      targetId: run.id,
      metadata: {
        status: s.status,
        fault: m.fault,
        failure_class: s.failureClass,
        limit: m.limit ?? null,
        runner_ms: m.usage.runner_ms,
        metered_ms: s.meteredMs,
        billed_units: settled.entry.units,
        billable_micro_usd: settled.entry.billable_micro_usd,
        report: report.status,
        // Outcomes only; the engine's text stays in the run record.
        credential_check: credentials ? { baseline: credentials.baseline, candidate: credentials.candidate } : null,
      },
      at: now,
    });
    return { accepted: true, duplicate: false };
  });
}

/** The executor would not accept something we handed out. Whatever the reason, the customer did nothing wrong. */
async function acceptRejection(m: z.infer<typeof rejectionSchema>, keys: ExecutorKeys, now: number): Promise<Ack> {
  if (m.executor_id !== keys.executorId) return { accepted: false, reason: 'executor_mismatch' };
  // The executor already accepted this job once and is running it; the copy it refused changes nothing.
  if (m.code === 'replayed') return { accepted: true, reason: 'already_running' };
  // A probe is rejected the same way as a job: by the hash of what was handed out.
  if (await rejectProbe(m.payload_sha256, keys.executorId, m.code, now)) return { accepted: true };
  return tx(async () => {
    const run = await maybeOne<ManagedRunRow>(`SELECT * FROM parity.managed_runs WHERE job_payload_sha256 = $1 AND executor_id = $2 AND status = 'dispatched' FOR UPDATE`, [m.payload_sha256, keys.executorId]);
    if (!run) return { accepted: false, reason: 'unknown_dispatch' };
    await finishWithoutResult(run, { status: 'failed', failureClass: 'platform', reason: `the executor rejected the dispatch (${m.code}); nothing was run`, close: 'release' }, now);
    return { accepted: true };
  });
}

/** Largest result body: a report as large as an upload may be, in base64, inside two layers of JSON. */
export const resultBodyLimit = (): number => Math.ceil((config.limits.ingestBodyBytes * 4) / 3) + 256 * 1024;

export async function handleResults(req: Request, now = Date.now()): Promise<Response> {
  const { keys, body } = await authenticate(req, EXECUTOR_PATH.results, resultBodyLimit());
  let envelope: Envelope;
  try {
    envelope = JSON.parse(fromUtf8(body)) as Envelope;
  } catch {
    throw new HttpError(400, 'invalid_request', 'The body is not valid JSON.');
  }
  // The result is signed on its own, under its own context, so it stays attributable wherever it is stored.
  const opened = openEnvelope('result', envelope, keys.signingPublicKeys, config.limits.ingestBodyBytes + 128 * 1024);
  if (!opened.ok) throw opened.code === 'too_large' ? new HttpError(413, 'payload_too_large', 'The result is larger than this service accepts.') : unauthenticated('result_signature_invalid');
  let message: unknown;
  try {
    message = JSON.parse(fromUtf8(opened.payload));
  } catch {
    throw new HttpError(400, 'invalid_request', 'The result is not valid JSON.');
  }
  const kind = (message as { kind?: unknown } | null)?.kind;
  if (kind === 'rejection') {
    const parsed = rejectionSchema.safeParse(message);
    if (!parsed.success) throw new HttpError(400, 'invalid_request', 'The rejection is not well formed.');
    return json(await acceptRejection(parsed.data, keys, now));
  }
  const parsed = resultSchema.safeParse(message);
  if (!parsed.success) throw new HttpError(400, 'invalid_request', 'The result is not well formed.');
  return json(await acceptResult(parsed.data, keys, appOrigin(req), now));
}

// ---- probe results ------------------------------------------------------------------------------------------

const PROBE_RESULT_BYTES = 16 * 1024;

/**
 * The result of a verification probe. Authenticated twice by the executor's
 * key: the request, and the envelope inside it under the probe-result
 * context, so a run's result can never be presented here, nor a probe's
 * result as a run's.
 */
export async function handleProbeResults(req: Request, now = Date.now()): Promise<Response> {
  const { keys, body } = await authenticate(req, EXECUTOR_PATH.probeResults, PROBE_RESULT_BYTES);
  let envelope: Envelope;
  try {
    envelope = JSON.parse(fromUtf8(body)) as Envelope;
  } catch {
    throw new HttpError(400, 'invalid_request', 'The body is not valid JSON.');
  }
  const opened = openEnvelope('probe_result', envelope, keys.signingPublicKeys, PROBE_RESULT_BYTES);
  if (!opened.ok) throw opened.code === 'too_large' ? new HttpError(413, 'payload_too_large', 'The result is larger than this service accepts.') : unauthenticated('result_signature_invalid');
  let message: unknown;
  try {
    message = JSON.parse(fromUtf8(opened.payload));
  } catch {
    throw new HttpError(400, 'invalid_request', 'The result is not valid JSON.');
  }
  const parsed = probeResultSchema.safeParse(message);
  if (!parsed.success) throw new HttpError(400, 'invalid_request', 'The probe result is not well formed.');
  return json(await acceptProbeResult(parsed.data, keys, now));
}

// ---- what an operator can see ------------------------------------------------------------------------------

export interface ExecutorStatus {
  executor_id: string;
  last_poll_at: string;
  /** The executor's clock minus this server's, in seconds, at its last poll. Jobs fail beyond ±60. */
  clock_skew_s: number;
  version: string;
  free_slots: number;
  active: string[];
  /** What it said it can do in its last poll. Without `probe`, no destination can be verified by the HTTP method. */
  capabilities: string[];
}

export async function executorStatus(): Promise<ExecutorStatus[]> {
  const rows = await query<{ executor_id: string; last_poll_at: number; clock_skew_s: number; version: string; free_slots: number; active: string[]; capabilities: string[] }>(
    'SELECT executor_id, last_poll_at, clock_skew_s, version, free_slots, active, capabilities FROM parity.managed_executors ORDER BY executor_id',
  );
  return rows.map((r) => ({ ...r, last_poll_at: new Date(r.last_poll_at).toISOString() }));
}
