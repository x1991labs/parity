/**
 * Managed runs: admission, the record, cancellation, the ways a run ends, and
 * the sweeps that close what nobody reported. The conversation with the
 * executor is in executor.ts; the money is in ../usage-ledger.ts.
 *
 * ADMISSION (createManagedRun), in this order, and nothing is stored unless
 * every step passes:
 *   gate → workspace, role, entitlement → input → project → kill switch →
 *   executor configured → both origins verified by THIS workspace and
 *   unexpired → the plan does not switch the credential preflight off (the
 *   plan is parsed here, last of the steps that hold no lock: planPreflight)
 *   → one transaction: atomic spending reservation sized from the
 *   run's maximum duration (which locks the workspace's account row), the
 *   concurrency limit, the daily ceilings, the sealed credentials, the row.
 *
 * REPORTS. A run's report carries the differences by default, not the bodies
 * they were found in (`share`, DEFAULT_SHARE). The executor reduces it before
 * it leaves the run process; ingestion redacts it again and stores it
 * encrypted, like an uploaded one.
 *
 * CREDENTIALS. Plaintext exists in one place on this side: the memory of the
 * request that supplied it (the parsed request body), from the moment the
 * body is read until that request returns. It is sealed to the executor's
 * X25519 public key before anything is written; the control plane holds no
 * key that opens the box. The database, the audit log, the logs, the poll
 * response and every error message hold ciphertext or names, never a value.
 * The ciphertext is deleted when the run ends. On the executor the supervisor
 * opens the box, hands the values to the run process on standard input and
 * wipes its copy; the run process holds them until it exits.
 *
 * BILLING (owner, 29 November 2026). Nothing here computes money. A run
 * reserves before it exists, and is closed exactly once: settled from the
 * executor's reported runner time (never more than the time since hand-out,
 * never more than the reservation), or settled at zero with the reason when
 * the failure is ours (executor fault, lease expiry, an operator's
 * cancellation, a dispatch the executor rejected), or released when it never
 * started.
 *
 *   - The one meter is the runner-second. There is no per-request fee, no
 *     per-run fee and no fee for verifying a destination: a verification probe
 *     reserves nothing and writes nothing to the ledger.
 *   - Runner time is the life of the run process, so it includes the engine's
 *     CREDENTIAL PREFLIGHT, which is mandatory: a plan that switches it off is
 *     refused here (and again by the executor, which parses the plan with the
 *     engine's own parser and is therefore the authority). Mandatory means
 *     that it cannot be switched off, NOT that every run is checked: the
 *     check is made with the plan's own plain reads, and a plan that has none
 *     gives it nothing to ask (see NOT CHECKED below).
 *   - The reservation and the hard spending limit are sized from the run's
 *     maximum duration, which the executor enforces from the start of the run
 *     process: preflight and scenarios together can never outlast it.
 *   - Queue time is recorded and never billed.
 *   - A run the customer's configuration stopped (credentials an environment
 *     rejects, an authorisation that expired mid-run) is billed for the
 *     runner-seconds it actually used and says what to correct.
 *   - The preflight has three outcomes for each environment: accepted,
 *     rejected, not established. Only a rejection stops a run. A run whose
 *     credentials were NOT ESTABLISHED (the check reached only operations
 *     that answer anyone) runs and is billed like any other, and its record
 *     says so (`credential_check`): it is never shown as a successful check.
 *   - NOT CHECKED. A plan in which no scenario is a read the check can use
 *     (every GET pins the status it expects, or the reads are HEADs, or each
 *     scenario has setup) is run with the check asking nothing. With
 *     credentials an environment rejects, such a run is not stopped: every
 *     scenario is sent and the whole run is billed. The executor says when
 *     that was the case and the record says `not_checked`; it is never shown
 *     as a successful check either. Whether such a plan should be refused
 *     instead is the owner's to decide (MANAGED_EXECUTION.md §14, row 30).
 */
import { isAlias, isMap, isScalar, parseAllDocuments, type YAMLMap } from 'yaml';
import { z } from 'zod';
import type { ManagedRunDto, ManagedRunResponse, ManagedRunsResponse, RunCostResponse } from '../../lib/api-types.ts';
import { requireProject, type AuthContext } from '../access.ts';
import { actorOf, recordAudit, type AuditInput } from '../audit.ts';
import { exec, jsonb, maybeOne, query, tx } from '../db.ts';
import { managedLimitsFor } from '../entitlements.ts';
import { config } from '../env.ts';
import { HttpError, badRequest, notFound } from '../errors.ts';
import { iso, isoOrNull, parse } from '../http.ts';
import { GLOBAL_SCOPE, dayPeriod, nextDay, reserve } from '../quotas.ts';
import { PARITY_PRODUCT, RESERVATION_GRACE_MS, RUNNER_SECOND, getRunCost, refusalError, releaseUsage, reserveUsage, settleUsage } from '../usage-ledger.ts';
import { executorKeys } from './executor-config.ts';
import { requireManaged } from './gate.ts';
import { originUrl } from './hosts.ts';
import { originFromInput, requireVerifiedDestination } from './verification.ts';
import { SHARE_LEVELS, b64, credentialsPlaintext, keyId, randomHex, seal, validCredentialName, type WireLimits, type WirePlan, type WireShare } from './wire.ts';

export type ManagedRunStatus = ManagedRunDto['status'];
export const TERMINAL: readonly ManagedRunStatus[] = ['completed', 'cancelled', 'limit_exceeded', 'refused', 'failed'];

export interface ManagedRunRow {
  id: string;
  org_id: string;
  project_id: string;
  status: ManagedRunStatus;
  baseline_destination_id: string;
  candidate_destination_id: string;
  baseline_origin: string;
  candidate_origin: string;
  plan: WirePlan;
  limits: WireLimits;
  allow_mutations: boolean;
  /** How much of what the APIs returned the run's report carries (wire.ts::WireShare). */
  share: WireShare;
  sealed_credentials: string | null;
  credential_names: string[];
  sealing_key_id: string | null;
  executor_id: string;
  nonce: string;
  reservation_id: string;
  max_duration_ms: number;
  cancel_requested_at: number | null;
  cancel_requested_by: string | null;
  cancel_origin: 'customer' | 'operator' | null;
  cancel_sent_at: number | null;
  queue_expires_at: number;
  handed_out_at: number | null;
  job_issued_at: number | null;
  job_expires_at: number | null;
  job_payload_sha256: string | null;
  dispatch_key_id: string | null;
  lease_expires_at: number | null;
  progress_completed: number | null;
  progress_total: number | null;
  progress_at: number | null;
  result_received_at: number | null;
  result_status: string | null;
  result_detail: string;
  limit_kind: string | null;
  refusal: string | null;
  fault: 'none' | 'job' | 'executor' | null;
  failure_class: 'none' | 'customer' | 'platform' | null;
  failure_reason: string;
  /** What the engine's credential check established, or that it asked nothing (executor.ts::credentialCheck). Null: nothing was reported. */
  credential_check: ManagedRunDto['credential_check'];
  runner_ms: number | null;
  executor_queued_ms: number | null;
  metered_ms: number | null;
  requests: number | null;
  response_bytes: number | null;
  refused_requests: number | null;
  run_id: string | null;
  report_status: 'stored' | 'none' | 'rejected' | null;
  report_detail: string;
  finished_at: number | null;
  created_by: string | null;
  created_at: number;
  updated_at: number;
}

export function runDto(row: ManagedRunRow): ManagedRunDto {
  return {
    id: row.id,
    project_id: row.project_id,
    status: row.status,
    baseline: row.baseline_origin,
    candidate: row.candidate_origin,
    credential_names: row.credential_names,
    share: row.share,
    max_duration_ms: row.max_duration_ms,
    cancel_requested_at: isoOrNull(row.cancel_requested_at),
    progress: row.progress_at !== null && row.progress_total !== null ? { completed: row.progress_completed ?? 0, total: row.progress_total, at: iso(row.progress_at) } : null,
    detail: row.result_detail || null,
    limit: row.limit_kind,
    refusal: row.refusal,
    failure_class: row.failure_class,
    failure_reason: row.failure_reason || null,
    credential_check: row.credential_check ?? null,
    usage:
      row.runner_ms === null
        ? null
        : { runner_ms: row.runner_ms, metered_ms: row.metered_ms ?? 0, executor_queued_ms: row.executor_queued_ms ?? 0, requests: row.requests ?? 0, response_bytes: row.response_bytes ?? 0 },
    run_id: row.run_id,
    report_status: row.report_status,
    report_detail: row.report_detail || null,
    created_at: iso(row.created_at),
    handed_out_at: isoOrNull(row.handed_out_at),
    finished_at: isoOrNull(row.finished_at),
  };
}

// ---- limits ----------------------------------------------------------------------------------

/**
 * The time budget that must hold for a reservation to outlive its run: queue
 * wait + job validity + execution + lease margin must end before the ledger's
 * own sweep would release the reservation (maximum + RESERVATION_GRACE_MS).
 */
export function timingIsConsistent(): boolean {
  return (config.managed.queueTtlSeconds + config.managed.jobTtlSeconds + config.managed.leaseMarginSeconds) * 1000 + STOP_GRACE_MS < RESERVATION_GRACE_MS;
}
/** Time the executor may take to stop a run after its deadline (its cancel grace, 8 s by default) plus delivery. */
export const STOP_GRACE_MS = 30_000;

/** The limits a job carries (MANAGED_EXECUTION.md §8). The executor caps them again with its own. */
export function jobLimits(maxDurationMs: number): WireLimits {
  const limit = (name: string, fallback: number): number => config.managed.limit(name, fallback);
  return {
    max_duration_ms: maxDurationMs,
    max_requests: limit('max_requests', 10_000),
    max_response_bytes: limit('max_response_bytes', 1024 * 1024),
    max_total_response_bytes: limit('max_total_response_bytes', 512 * 1024 * 1024),
    max_scenarios: limit('max_scenarios', 1_000),
    concurrency: limit('concurrency', 8),
    requests_per_second: limit('requests_per_second', 20),
    request_timeout_ms: limit('request_timeout_ms', 30_000),
  };
}

// ---- the kill switch --------------------------------------------------------------------------

export interface KillSwitch {
  paused: boolean;
  /** Where the pause comes from: the environment variable, the stored switch, or both. */
  sources: ('environment' | 'operator')[];
  reason: string | null;
  updated_at: string | null;
}

/**
 * Whether hand-out is stopped. Two switches, either is enough:
 * PARITY_MANAGED_DISPATCH_PAUSED=1 in the environment, and a stored switch an
 * operator flips without a deployment. Read on every poll, so it takes effect
 * with the next hand-out attempt.
 */
export async function killSwitch(): Promise<KillSwitch> {
  const row = await maybeOne<{ value: { paused?: boolean; reason?: string }; updated_at: number }>(`SELECT value, updated_at FROM parity.managed_settings WHERE key = 'dispatch_paused'`);
  const sources: KillSwitch['sources'] = [];
  if (config.managed.dispatchPaused) sources.push('environment');
  if (row?.value.paused === true) sources.push('operator');
  return { paused: sources.length > 0, sources, reason: row?.value.paused === true ? (row.value.reason ?? null) : null, updated_at: row ? iso(row.updated_at) : null };
}

const pausedError = (): HttpError => new HttpError(503, 'managed_execution_paused', 'Managed execution is paused by the operator. Nothing was run and nothing was charged.');

const killSchema = z.object({
  paused: z.boolean(),
  reason: z.string().max(300).optional(),
  /** Also stop what is in flight: queued runs fail unbilled, running ones are sent a cancellation and are not billed. */
  stop_running: z.boolean().optional(),
});

/** The operator's switch. Callers are authorised by the route (internal credentials). */
export async function setKillSwitch(body: unknown, now = Date.now()): Promise<KillSwitch & { stopped: { queued: number; running: number } }> {
  const input = parse(killSchema, body);
  const stopped = { queued: 0, running: 0 };
  await tx(async () => {
    await exec(
      `INSERT INTO parity.managed_settings (key, value, updated_by, updated_at) VALUES ('dispatch_paused', $1::jsonb, 'operator', $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
      [jsonb({ paused: input.paused, reason: input.reason ?? '' }), now],
    );
    if (input.paused && input.stop_running) {
      const queued = await query<ManagedRunRow>(`SELECT * FROM parity.managed_runs WHERE status = 'queued' ORDER BY created_at LIMIT 500 FOR UPDATE`);
      for (const run of queued) {
        await finishWithoutResult(run, { status: 'failed', failureClass: 'platform', reason: 'Stopped by the operator before it started.', close: 'release' }, now);
        stopped.queued++;
      }
      stopped.running = await exec(
        `UPDATE parity.managed_runs SET cancel_requested_at = $1, cancel_requested_by = 'operator', cancel_origin = 'operator', updated_at = $1
          WHERE status = 'dispatched' AND cancel_requested_at IS NULL`,
        [now],
      );
    }
    await recordAudit({ action: 'managed.kill_switch', targetType: 'managed_settings', targetId: 'dispatch_paused', metadata: { paused: input.paused, reason: input.reason ?? '', stop_running: input.stop_running === true, ...stopped }, at: now });
  });
  return { ...(await killSwitch()), stopped };
}

// ---- admission ----------------------------------------------------------------------------------

/** `child.rs::safe_relative_path`: a plan file name the executor accepts. */
export function safeRelativePath(name: string): boolean {
  const segments = name.split('/');
  return name.length > 0 && name.length <= 200 && segments.length <= 4 && segments.every((s) => s.length > 0 && s.length <= 100 && !s.startsWith('.') && /^[A-Za-z0-9._-]+$/.test(s));
}

export const MAX_PLAN_CONFIG_BYTES = 256 * 1024;
export const MAX_PLAN_FILES = 64;
export const MAX_PLAN_BYTES = 2 * 1024 * 1024;
export const MAX_CREDENTIALS = 16;
export const MAX_CREDENTIAL_BYTES = 8 * 1024;
/** The request body of a new run: the plan, plus room for the rest. */
export const MAX_RUN_REQUEST_BYTES = MAX_PLAN_BYTES + 512 * 1024;

const createSchema = z.object({
  /** Project id or slug: where the report is stored. */
  project: z.string().min(1).max(128),
  /** The two origins. Each must be verified by this workspace. */
  baseline: z.string().min(1).max(2048),
  candidate: z.string().min(1).max(2048),
  plan: z.object({
    /** `parity.yaml`. Its environment URLs must be the two origins; the executor enforces that. */
    config: z.string().min(1).max(MAX_PLAN_CONFIG_BYTES),
    files: z.record(z.string(), z.string()).default({}),
  }),
  /** Name → value, for this run only. The plan refers to a value as ${NAME}. */
  credentials: z.record(z.string(), z.string()).default({}),
  /** Hard stop, in seconds. Default and upper bound: the plan's longest run. Also the size of the reservation. */
  max_duration_s: z.number().int().min(1).max(86_400).optional(),
  /**
   * How much of what the two environments returned the stored report carries.
   * Default `differences`: what differed, with the differing values, and no
   * other response content. `outline` is stricter (no returned value at all).
   * `full` (whole requests and responses, as the engine redacted them) only
   * when the run asks for it by name: it is never a default.
   */
  share: z.enum(SHARE_LEVELS as [WireShare, ...WireShare[]]).optional(),
});

const byteLength = (text: string): number => new TextEncoder().encode(text).length;

/**
 * What a managed run's report carries unless the run asks otherwise: the
 * differences, with the differing values, and nothing else the APIs returned
 * (MANAGED_EXECUTION.md §9 and §14, rows 6 and 17; the same default as an
 * upload from the command line). The level travels in the signed job and the
 * executor applies it in the run process, with the engine's own reduction, so
 * what was not asked for never reaches this application.
 */
export const DEFAULT_SHARE: WireShare = 'differences';

/**
 * What a plan's configuration says about the credential preflight, read from
 * the PARSED document: the member `preflight` of the mapping `execution` at
 * the top of the plan, and no other. A query parameter, a header, a body
 * member, a variable or a scenario called `preflight` is the customer's own
 * business and is never looked at.
 *
 *   on           the setting is absent or `true`: nothing to refuse.
 *   off          it is the boolean `false`: the check would be switched off.
 *   not_boolean  it is there and is neither: `no`, `off`, `yes`, a quoted
 *                word, a number, a null, a list. The engine reads only
 *                `true` and `false` as booleans, and refuses such a plan as
 *                invalid; so do we, saying what the setting accepts.
 *   unreadable   this side cannot say: not YAML, more than one document,
 *                `execution` or `preflight` given twice, or no mapping with
 *                an `execution` mapping in it. Nothing is refused here on
 *                that ground.
 *
 * The credential preflight cannot be switched off in a managed comparison.
 * Where the plan has a read the check can use, it is what ends a run whose
 * credentials an environment rejects after a handful of reads, instead of
 * after its whole time limit at the customer's expense. (Where the plan has
 * none, the check asks nothing and the run's record says so: executor.ts,
 * CREDENTIALS_NOT_CHECKED.)
 *
 * This is an early, clear refusal and NOT the authority. The plan is run by
 * the engine, whose YAML parser is not this one (it takes U+2028, U+2029 and
 * U+0085 for line breaks, for one), and the executor asks that parser:
 * `child.rs::prepare` refuses a plan with the check off (`preflight_disabled`)
 * and a plan it cannot parse (`plan`) before anything is sent. Whatever this
 * function makes of a plan, a run without the setting does not happen.
 *
 * COST. This runs on the request's own thread, on text the caller wrote, so
 * it must cost time in proportion to the plan's size and no more:
 *   - The parser's own check that no key of a mapping is given twice compares
 *     every key with every earlier key of its mapping: quadratic, and tens of
 *     seconds of processor time for one mapping of tens of thousands of keys
 *     inside the 256 KiB a plan may be. It is switched off (`uniqueKeys`),
 *     and the two keys that are read are counted instead, in one pass each.
 *     A key given twice anywhere else is not looked for: the engine refuses
 *     such a plan as invalid, and it changes nothing about the setting.
 *   - Aliases are followed to the one node asked about; the document is never
 *     expanded, so a plan built to grow when expanded is not grown.
 * What remains is one parse: a few tenths of a second of processor time for
 * a plan at the size limit, measured in tests/managed-dispatch.test.ts
 * ("reading a plan costs processor time in proportion to its size"). It is
 * also why admission reads the plan only after the checks that cost less.
 */
export type PlanPreflight = 'on' | 'off' | 'not_boolean' | 'unreadable';

export function planPreflight(configText: string): PlanPreflight {
  let documents: ReturnType<typeof parseAllDocuments>;
  try {
    // Errors are kept (a second document, broken syntax); warnings are not printed. `uniqueKeys: false`: see COST.
    documents = parseAllDocuments(configText, { logLevel: 'error', prettyErrors: false, uniqueKeys: false });
  } catch {
    return 'unreadable';
  }
  if (!Array.isArray(documents) || documents.length !== 1) return 'unreadable';
  const document = documents[0]!;
  if (document.errors.length > 0) return 'unreadable';
  /** The node an alias stands for; any other node as it is. (An alias cannot itself be anchored: one step.) */
  const resolved = (node: unknown): unknown => {
    for (let hops = 0; isAlias(node) && hops < 8; hops++) node = node.resolve(document);
    return node;
  };
  /** The value under `name` in a mapping and how many times the key is given, in one pass over its members. */
  const member = (map: YAMLMap, name: string): { times: number; value: unknown } => {
    let times = 0;
    let value: unknown;
    for (const pair of map.items) {
      if (isScalar(pair.key) && pair.key.value === name) {
        times++;
        value = pair.value;
      }
    }
    return { times, value };
  };
  const top = resolved(document.contents);
  if (!isMap(top)) return 'unreadable';
  const execution = member(top, 'execution');
  if (execution.times === 0) return 'on';
  if (execution.times > 1) return 'unreadable';
  const settings = resolved(execution.value);
  if (!isMap(settings)) return 'unreadable';
  const preflight = member(settings, 'preflight');
  if (preflight.times === 0) return 'on';
  if (preflight.times > 1) return 'unreadable';
  const setting = resolved(preflight.value);
  if (!isScalar(setting) || typeof setting.value !== 'boolean') return 'not_boolean';
  return setting.value ? 'on' : 'off';
}

export const PREFLIGHT_REQUIRED =
  'The credential preflight cannot be switched off in managed execution: before the scenarios run, a few of the plan\'s own reads check that each environment accepts its credentials, so that a run with rejected credentials stops there instead of running to its time limit. Remove `preflight: false` from `execution` in the plan. Nothing was run and nothing was charged.';
export const PREFLIGHT_NOT_BOOLEAN =
  '`execution.preflight` in the plan is neither `true` nor `false`, which are the only values the engine reads there (`yes`, `no`, `on`, `off`, a number, a quoted word and an empty value are not). The credential preflight cannot be switched off in managed execution, so the setting can only be `true`: remove the line. Nothing was run and nothing was charged.';

/**
 * Admits a managed run or says exactly why not. Members and admins.
 * 201 with the run in state `queued`; the executor collects it on its next poll.
 */
export async function createManagedRun(auth: AuthContext, orgRef: string, body: unknown, ip: string | null = null, now = Date.now()): Promise<ManagedRunResponse> {
  const { org } = requireManaged(auth, orgRef, 'member');
  const input = parse(createSchema, body);

  const files = Object.entries(input.plan.files);
  if (files.length > MAX_PLAN_FILES) throw badRequest(`A plan can carry at most ${MAX_PLAN_FILES} files.`);
  for (const [name] of files) if (!safeRelativePath(name)) throw badRequest('A plan file name must be a plain relative path (letters, digits, dot, dash, underscore; at most four levels; no leading dot).');
  const planBytes = byteLength(input.plan.config) + files.reduce((sum, [name, text]) => sum + name.length + byteLength(text), 0);
  if (planBytes > MAX_PLAN_BYTES) throw badRequest(`A plan can be at most ${MAX_PLAN_BYTES} bytes in total.`);
  const credentialNames = Object.keys(input.credentials).sort();
  if (credentialNames.length > MAX_CREDENTIALS) throw badRequest(`A run can carry at most ${MAX_CREDENTIALS} credentials.`);
  for (const name of credentialNames) {
    // Messages name the credential, never its value.
    if (!validCredentialName(name)) throw badRequest('A credential name may only contain letters, digits and underscores.');
    const value = input.credentials[name]!;
    if (value.length === 0 || byteLength(value) > MAX_CREDENTIAL_BYTES || value.includes('\u0000')) throw badRequest(`Credential ${name} is empty or too long.`);
  }

  const { project } = await requireProject(auth, orgRef, input.project, 'member');
  if ((await killSwitch()).paused) throw pausedError();
  const keys = executorKeys();
  if (!timingIsConsistent()) throw new HttpError(503, 'managed_execution_unconfigured', 'Managed execution is misconfigured on this service (its time limits do not fit a reservation).');

  const baseline = originFromInput(input.baseline);
  const candidate = originFromInput(input.candidate);
  const baselineRow = await requireVerifiedDestination(org.id, baseline, now);
  const candidateRow = await requireVerifiedDestination(org.id, candidate, now);

  // The plan is parsed last of the checks that hold no lock: it is the one whose cost grows with what the
  // caller sent, so only a workspace that could run the plan (a project, two verified origins) pays for it.
  const preflight = planPreflight(input.plan.config);
  if (preflight === 'off' || preflight === 'not_boolean') {
    throw new HttpError(400, 'preflight_required', preflight === 'off' ? PREFLIGHT_REQUIRED : PREFLIGHT_NOT_BOOLEAN, { setting: 'execution.preflight' });
  }

  const planLimits = managedLimitsFor(org);
  const maxDurationS = Math.min(input.max_duration_s ?? planLimits.max_run_seconds, planLimits.max_run_seconds);
  const runId = `mrun_${randomHex(12)}`;
  const nonce = randomHex(16);

  const row = await tx(async () => {
    // Locks the workspace's account row until this transaction ends: admission is serialised per workspace.
    const reserved = await reserveUsage({ orgId: org.id, product: PARITY_PRODUCT, meter: RUNNER_SECOND, subjectId: runId, maxUnits: maxDurationS > 0 ? maxDurationS : undefined, actor: auth.user.id, now });
    if (!reserved.ok) throw refusalError(reserved);

    const active = (await maybeOne<{ n: number }>(`SELECT COUNT(*)::int AS n FROM parity.managed_runs WHERE org_id = $1 AND status IN ('queued', 'dispatched')`, [org.id]))!.n;
    if (active >= config.managed.concurrentRuns) {
      throw new HttpError(429, 'concurrency_limit', `This workspace already has ${active} managed runs queued or running; the limit is ${config.managed.concurrentRuns}. Nothing was run and nothing was charged.`, { limit: 'concurrent_runs', value: config.managed.concurrentRuns });
    }
    const resets = iso(nextDay(now));
    const daily = await reserve(org.id, 'managed_runs', dayPeriod(now), config.managed.runsPerDay, 1, now);
    if (!daily.ok) throw new HttpError(429, 'quota_exceeded', `This workspace has reached its limit of ${config.managed.runsPerDay} managed runs a day. It resets at ${resets}.`, { limit: 'managed_runs_per_day', resets_at: resets });
    const global = await reserve(GLOBAL_SCOPE, 'managed_runs', dayPeriod(now), config.managed.globalRunsPerDay, 1, now);
    if (!global.ok) throw new HttpError(503, 'service_limit_reached', `The service has reached its daily limit of managed runs. It resets at ${resets}. Nothing was run and nothing was charged.`, { limit: 'global_managed_runs_per_day', resets_at: resets });

    // The only use of the credential values: into the box, then gone.
    let sealed: string | null = null;
    if (credentialNames.length > 0) {
      const plaintext = credentialsPlaintext({ jobId: runId, tenantId: org.id, nonce, values: input.credentials });
      sealed = b64(seal(keys.sealingPublicKey, plaintext));
      plaintext.fill(0);
    }
    const maxDurationMs = reserved.maxUnits * 1000;
    const inserted = (await maybeOne<ManagedRunRow>(
      `INSERT INTO parity.managed_runs (id, org_id, project_id, status, baseline_destination_id, candidate_destination_id, baseline_origin, candidate_origin, plan, limits,
                                        allow_mutations, sealed_credentials, credential_names, sealing_key_id, executor_id, nonce, reservation_id, max_duration_ms,
                                        queue_expires_at, created_by, created_at, updated_at, share)
       VALUES ($1, $2, $3, 'queued', $4, $5, $6, $7, $8::jsonb, $9::jsonb, false, $10, $11::jsonb, $12, $13, $14, $15, $16, $17, $18, $19, $19, $20)
       RETURNING *`,
      [
        runId, org.id, project.id, baselineRow.id, candidateRow.id, originUrl(baseline), originUrl(candidate),
        jsonb({ config: input.plan.config, files: input.plan.files }), jsonb(jobLimits(maxDurationMs)),
        sealed, jsonb(credentialNames), keyId(keys.sealingPublicKey), keys.executorId, nonce, reserved.reservation.id, maxDurationMs,
        now + config.managed.queueTtlSeconds * 1000, auth.user.id, now, input.share ?? DEFAULT_SHARE,
      ],
    ))!;
    await recordAudit({
      orgId: org.id,
      projectId: project.id,
      actor: actorOf(auth),
      action: 'managed.run.created',
      targetType: 'managed_run',
      targetId: runId,
      // Names of credentials only. Never a value, never the plan.
      metadata: { baseline: originUrl(baseline), candidate: originUrl(candidate), max_duration_s: reserved.maxUnits, reserved_micro_usd: reserved.heldMicroUsd, credential_names: credentialNames, plan_bytes: planBytes, share: input.share ?? DEFAULT_SHARE },
      ip,
      at: now,
    });
    return inserted;
  });
  return { run: runDto(row), cost: await costOf(auth, orgRef, row.id) };
}

async function costOf(auth: AuthContext, orgRef: string, runId: string): Promise<RunCostResponse | null> {
  try {
    return await getRunCost(auth, orgRef, runId);
  } catch (err) {
    if (err instanceof HttpError && err.status === 404) return null;
    throw err;
  }
}

// ---- read ------------------------------------------------------------------------------------------

export async function listManagedRuns(auth: AuthContext, orgRef: string, options: { project?: string | null; limit?: number } = {}): Promise<ManagedRunsResponse> {
  const { org } = requireManaged(auth, orgRef, 'viewer');
  const limit = Math.min(Math.max(1, options.limit ?? 50), 200);
  const rows = options.project
    ? await query<ManagedRunRow>(
        `SELECT r.* FROM parity.managed_runs r JOIN parity.projects p ON p.id = r.project_id AND p.org_id = r.org_id
          WHERE r.org_id = $1 AND (p.id = $2 OR p.slug = $2) ORDER BY r.created_at DESC, r.id LIMIT $3`,
        [org.id, options.project, limit],
      )
    : await query<ManagedRunRow>('SELECT * FROM parity.managed_runs WHERE org_id = $1 ORDER BY created_at DESC, id LIMIT $2', [org.id, limit]);
  return { runs: rows.map(runDto) };
}

export async function getManagedRun(auth: AuthContext, orgRef: string, runId: string): Promise<ManagedRunResponse> {
  const { org } = requireManaged(auth, orgRef, 'viewer');
  const row = await maybeOne<ManagedRunRow>('SELECT * FROM parity.managed_runs WHERE id = $1 AND org_id = $2', [runId, org.id]);
  if (!row) throw notFound();
  return { run: runDto(row), cost: await costOf(auth, orgRef, row.id) };
}

// ---- the ways a run ends without a result -------------------------------------------------------

export interface EndWithoutResult {
  status: Extract<ManagedRunStatus, 'cancelled' | 'refused' | 'failed'>;
  failureClass: 'none' | 'customer' | 'platform';
  reason: string;
  /**
   * `release`: it never executed, nothing to meter. `settle_platform`: it was
   * handed out and we lost it; settled at zero as a failure attributable to us,
   * with the time since hand-out recorded as waived.
   */
  close: 'release' | 'settle_platform';
  audit?: Pick<AuditInput, 'actor' | 'ip'>;
}

/** Call inside `tx` with the run row locked. Closes the reservation, drops the sealed credentials, records the end. */
export async function finishWithoutResult(run: ManagedRunRow, end: EndWithoutResult, now: number): Promise<ManagedRunRow> {
  if (end.close === 'settle_platform') {
    await settleUsage({
      orgId: run.org_id,
      product: PARITY_PRODUCT,
      reservationId: run.reservation_id,
      queuedAt: run.created_at,
      startedAt: run.handed_out_at ?? now,
      endedAt: now,
      outcome: 'failed',
      failure: { attributableTo: 'platform', reason: end.reason },
      actor: 'control-plane',
      now,
    });
  } else {
    const whose = end.failureClass === 'platform' ? ' Attributable to us.' : '';
    await releaseUsage({ orgId: run.org_id, product: PARITY_PRODUCT, reservationId: run.reservation_id, reason: `Not billed: ${end.reason}${whose}`, actor: 'control-plane', now });
  }
  const updated = (await maybeOne<ManagedRunRow>(
    `UPDATE parity.managed_runs
        SET status = $3, failure_class = $4, failure_reason = $5, sealed_credentials = NULL, finished_at = $6, updated_at = $6
      WHERE id = $1 AND org_id = $2 RETURNING *`,
    [run.id, run.org_id, end.status, end.failureClass, end.reason.slice(0, 500), now],
  ))!;
  await recordAudit({
    orgId: run.org_id,
    projectId: run.project_id,
    actor: end.audit?.actor ?? {},
    action: 'managed.run.finished',
    targetType: 'managed_run',
    targetId: run.id,
    metadata: { status: end.status, failure_class: end.failureClass, reason: end.reason.slice(0, 300), billed: false },
    ip: end.audit?.ip ?? null,
    at: now,
  });
  return updated;
}

// ---- cancellation -------------------------------------------------------------------------------------

/**
 * Asks for a run to stop. Members and admins. A queued run ends here, unbilled.
 * A dispatched run is sent a signed cancellation with the executor's next
 * poll; it ends when the executor reports the partial result, and is billed
 * for the time it executed. Asking twice changes nothing.
 */
export async function cancelManagedRun(auth: AuthContext, orgRef: string, runId: string, ip: string | null = null, now = Date.now()): Promise<ManagedRunResponse> {
  const { org } = requireManaged(auth, orgRef, 'member');
  const row = await tx(async () => {
    const run = await maybeOne<ManagedRunRow>('SELECT * FROM parity.managed_runs WHERE id = $1 AND org_id = $2 FOR UPDATE', [runId, org.id]);
    if (!run) throw notFound();
    if (run.status === 'queued') {
      return finishWithoutResult(run, { status: 'cancelled', failureClass: 'none', reason: 'Cancelled before it started; nothing was run.', close: 'release', audit: { actor: actorOf(auth), ip } }, now);
    }
    if (run.status !== 'dispatched' || run.cancel_requested_at !== null) return run;
    const updated = (await maybeOne<ManagedRunRow>(
      `UPDATE parity.managed_runs SET cancel_requested_at = $3, cancel_requested_by = $4, cancel_origin = 'customer', updated_at = $3 WHERE id = $1 AND org_id = $2 RETURNING *`,
      [run.id, org.id, now, auth.user.id],
    ))!;
    await recordAudit({ orgId: org.id, projectId: run.project_id, actor: actorOf(auth), action: 'managed.run.cancel_requested', targetType: 'managed_run', targetId: run.id, metadata: {}, ip, at: now });
    return updated;
  });
  return { run: runDto(row), cost: await costOf(auth, orgRef, row.id) };
}

// ---- sweeps (the periodic job) --------------------------------------------------------------------------

export interface ManagedSweepResult {
  /** Dispatched runs whose lease ran out with no result: failed as ours, settled at zero. */
  leases_expired: number;
  /** Queued runs no executor collected in time: failed as ours, released. */
  queue_expired: number;
  nonces_purged: number;
}

/**
 * Closes what nobody reported. Runs whether or not the gate is open: shutting
 * the gate must not leave a run and its reservation open for ever. It hands
 * nothing out and sends nothing anywhere.
 */
export async function sweepManagedRuns(now = Date.now(), limit = 100): Promise<ManagedSweepResult> {
  const result: ManagedSweepResult = { leases_expired: 0, queue_expired: 0, nonces_purged: 0 };
  const lost = await query<{ id: string }>(`SELECT id FROM parity.managed_runs WHERE status = 'dispatched' AND lease_expires_at < $1 ORDER BY lease_expires_at LIMIT $2`, [now, limit]);
  for (const { id } of lost) {
    await tx(async () => {
      const run = await maybeOne<ManagedRunRow>(`SELECT * FROM parity.managed_runs WHERE id = $1 AND status = 'dispatched' AND lease_expires_at < $2 FOR UPDATE`, [id, now]);
      if (!run) return;
      await finishWithoutResult(run, { status: 'failed', failureClass: 'platform', reason: 'lease expired: the executor reported no result in time', close: 'settle_platform' }, now);
      result.leases_expired++;
    });
  }
  const stale = await query<{ id: string }>(`SELECT id FROM parity.managed_runs WHERE status = 'queued' AND queue_expires_at < $1 ORDER BY queue_expires_at LIMIT $2`, [now, limit]);
  for (const { id } of stale) {
    await tx(async () => {
      const run = await maybeOne<ManagedRunRow>(`SELECT * FROM parity.managed_runs WHERE id = $1 AND status = 'queued' AND queue_expires_at < $2 FOR UPDATE`, [id, now]);
      if (!run) return;
      await finishWithoutResult(run, { status: 'failed', failureClass: 'platform', reason: 'no executor collected the run in time; nothing was run', close: 'release' }, now);
      result.queue_expired++;
    });
  }
  result.nonces_purged = await exec('DELETE FROM parity.managed_executor_nonces WHERE expires_at < $1', [now]);
  return result;
}
