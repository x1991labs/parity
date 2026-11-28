/**
 * Fixtures for the managed-execution tests: keys generated here (never from
 * the environment), the local DNS zone and probe table, and a stand-in for
 * the executor that signs its requests exactly as the crate does.
 */
import { localDnsZone } from '../src/server/adapters/dns/index.ts';
import { localProbeWeb } from '../src/server/adapters/probe/index.ts';
import { query } from '../src/server/db.ts';
import type { ManagedRunRow } from '../src/server/managed/runs.ts';
import { CONTEXT, EXECUTOR_PATH, b64, ed25519PublicKey, fromUtf8, openSealed, randomBytes, randomHex, signEnvelope, signRequest, unb64, utf8, x25519PublicKey, type Envelope, type WireJob } from '../src/server/managed/wire.ts';
import { call, type Actor, type Result } from './helpers.ts';

export const EXECUTOR_ID = 'exec-test-1';

export interface TestKeys {
  dispatchSeed: Uint8Array;
  dispatchPublic: Uint8Array;
  executorSeed: Uint8Array;
  executorPublic: Uint8Array;
  sealingSecret: Uint8Array;
  sealingPublic: Uint8Array;
}

export function newKeys(): TestKeys {
  const dispatchSeed = randomBytes(32);
  const executorSeed = randomBytes(32);
  const sealingSecret = randomBytes(32);
  return { dispatchSeed, dispatchPublic: ed25519PublicKey(dispatchSeed), executorSeed, executorPublic: ed25519PublicKey(executorSeed), sealingSecret, sealingPublic: x25519PublicKey(sealingSecret) };
}

/** Opens the gate and configures the executor relationship. `resetDb` undoes it before the next test. */
export function enableManaged(keys: TestKeys, extra: Record<string, string> = {}): void {
  Object.assign(process.env, {
    PARITY_MANAGED_EXECUTION: '1',
    PARITY_MANAGED_EXECUTOR_ID: EXECUTOR_ID,
    PARITY_MANAGED_EXECUTOR_SIGNING_PUBLIC_KEYS: b64(keys.executorPublic),
    PARITY_MANAGED_EXECUTOR_SEALING_PUBLIC_KEY: b64(keys.sealingPublic),
    PARITY_MANAGED_DISPATCH_SIGNING_KEY: b64(keys.dispatchSeed),
    ...extra,
  });
}

// ---- destinations ----------------------------------------------------------------------------

export const destinationsPath = (who: Actor): string => `/api/orgs/${who.orgId}/managed/destinations`;

/** Puts what a check needs into the local DNS zone: the host's public address and, for the DNS method, the TXT record. */
export function publish(destination: any, options: { address?: string | string[]; txt?: boolean } = {}): void {
  const zone = localDnsZone();
  const addresses = options.address === undefined ? ['93.184.216.34'] : [options.address].flat();
  zone.addresses.set(destination.host, addresses);
  if (options.txt !== false && destination.challenge?.dns) zone.txt.set(destination.challenge.dns.name, [destination.challenge.dns.value]);
}

/** Serves the HTTP token at the well-known URL in the local probe table. */
export function serveToken(destination: any): void {
  localProbeWeb().responses.set(destination.challenge.http.url, { status: 200, contentType: 'text/plain; charset=utf-8', body: `${destination.challenge.http.body}\n` });
}

export async function challenge(who: Actor, url: string, method: 'dns' | 'http' = 'dns', extra: Record<string, unknown> = {}): Promise<any> {
  const res = await call('POST', destinationsPath(who), { cookie: who.cookie, body: { url, method, ...extra } });
  if (res.status !== 201 && res.status !== 200) throw new Error(`challenge failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.destination;
}

export const check = (who: Actor, id: string): Promise<Result> => call('POST', `${destinationsPath(who)}/${id}/check`, { cookie: who.cookie });

/** A destination verified by DNS for `who`'s workspace. */
export async function verified(who: Actor, url: string, extra: Record<string, unknown> = {}): Promise<any> {
  const destination = await challenge(who, url, 'dns', extra);
  publish(destination);
  const res = await check(who, destination.id);
  if (res.status !== 200 || res.body.destination.status !== 'verified') throw new Error(`verification failed: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.destination;
}

// ---- the stand-in executor ---------------------------------------------------------------------

const API_PREFIX = '/api';
const nowS = (): number => Math.floor(Date.now() / 1000);

export interface ExecutorCallOptions {
  /** Sign with another key (an impostor). */
  seed?: Uint8Array;
  executorId?: string;
  /** Replace the signed headers. */
  headers?: Record<string, string | null>;
  /** Sign this path instead of the one being requested. */
  signedPath?: string;
  /** The connection: aborted when the executor goes away. */
  signal?: AbortSignal;
}

/** POSTs `body` to an executor endpoint, signed over the protocol path and the exact bytes, as `control.rs` does. */
export async function executorPost(keys: TestKeys, path: string, body: string, options: ExecutorCallOptions = {}): Promise<Result> {
  const signed = signRequest('POST', options.signedPath ?? path, utf8(body), options.seed ?? keys.executorSeed);
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-parity-executor': options.executorId ?? EXECUTOR_ID, 'x-parity-key-id': signed.keyId, 'x-parity-signature': signed.signature };
  for (const [name, value] of Object.entries(options.headers ?? {})) {
    if (value === null) delete headers[name];
    else headers[name] = value;
  }
  return call('POST', `${API_PREFIX}${path}`, { raw: body, headers, origin: null, signal: options.signal });
}

export interface PollOptions extends ExecutorCallOptions {
  freeSlots?: number;
  sentAt?: number;
  nonce?: string;
  waitS?: number;
  active?: string[];
}

export function pollBody(options: PollOptions = {}): string {
  return JSON.stringify({ executor_id: options.executorId ?? EXECUTOR_ID, sent_at: options.sentAt ?? nowS(), nonce: options.nonce ?? randomHex(12), free_slots: options.freeSlots ?? 2, active: options.active ?? [], wait_s: options.waitS ?? 0, version: '0.1.0' });
}

export const poll = (keys: TestKeys, options: PollOptions = {}): Promise<Result> => executorPost(keys, EXECUTOR_PATH.poll, pollBody(options), options);

/** Verifies a job envelope with the dispatch public key, as the executor would, and returns the job. */
export function openJob(keys: TestKeys, envelope: Envelope): WireJob {
  // Local import cycle avoided: the verification itself is wire.ts::openEnvelope, pinned against the crate's vectors.
  const signature = unb64(envelope.signature)!;
  const payload = unb64(envelope.payload)!;
  if (signature.length !== 64) throw new Error('bad signature length');
  const check = signEnvelope('job', payload, keys.dispatchSeed);
  if (check.signature !== envelope.signature || check.key_id !== envelope.key_id) throw new Error(`the job envelope is not signed by the dispatch key under ${JSON.stringify(CONTEXT.job)}`);
  return JSON.parse(fromUtf8(payload)) as WireJob;
}

export function openCredentials(keys: TestKeys, job: WireJob): Record<string, unknown> | null {
  if (!job.sealed_credentials) return null;
  const opened = openSealed(keys.sealingSecret, unb64(job.sealed_credentials)!);
  if (!opened) throw new Error('the sealed credentials did not open with the executor\'s key');
  return JSON.parse(fromUtf8(opened));
}

export interface ResultOptions extends ExecutorCallOptions {
  status?: string;
  fault?: string;
  billable?: boolean;
  runnerMs?: number;
  queuedMs?: number;
  detail?: string;
  limit?: string;
  refusal?: string;
  report?: unknown;
  /** Overrides of the fields copied from the job. */
  tenantId?: string;
  nonce?: string;
  jobId?: string;
  /** Sign the result envelope with another key than the request. */
  envelopeSeed?: Uint8Array;
}

export function resultMessage(job: Pick<WireJob, 'job_id' | 'tenant_id' | 'nonce'>, options: ResultOptions = {}): Record<string, unknown> {
  return {
    kind: 'result',
    version: 1,
    job_id: options.jobId ?? job.job_id,
    tenant_id: options.tenantId ?? job.tenant_id,
    executor_id: options.executorId ?? EXECUTOR_ID,
    nonce: options.nonce ?? job.nonce,
    status: options.status ?? 'completed',
    ...(options.detail !== undefined ? { detail: options.detail } : {}),
    ...(options.limit ? { limit: options.limit } : {}),
    ...(options.refusal ? { refusal: options.refusal } : {}),
    fault: options.fault ?? 'none',
    billable: options.billable ?? true,
    usage: { runner_ms: options.runnerMs ?? 0, queued_ms: options.queuedMs ?? 0, requests: 4, response_bytes: 512, refused_requests: 0 },
    ...(options.report !== undefined ? { report: options.report } : {}),
  };
}

/** Delivers a message the way `ControlClient::post_result` does: a result envelope, inside a signed request. */
export function postResultMessage(keys: TestKeys, message: unknown, options: ResultOptions = {}): Promise<Result> {
  const envelope = signEnvelope('result', utf8(JSON.stringify(message)), options.envelopeSeed ?? options.seed ?? keys.executorSeed);
  return executorPost(keys, EXECUTOR_PATH.results, JSON.stringify(envelope), options);
}

export const postResult = (keys: TestKeys, job: Pick<WireJob, 'job_id' | 'tenant_id' | 'nonce'>, options: ResultOptions = {}): Promise<Result> =>
  postResultMessage(keys, resultMessage(job, options), options);

export const runRow = async (id: string): Promise<ManagedRunRow> => (await query<ManagedRunRow>('SELECT * FROM parity.managed_runs WHERE id = $1', [id]))[0]!;

/** Moves a dispatched run's hand-out into the past, so that a reported runner time fits inside the time since hand-out. */
export async function ageHandOut(id: string, ms: number): Promise<void> {
  await query('UPDATE parity.managed_runs SET handed_out_at = handed_out_at - $2 WHERE id = $1', [id, ms]);
}
