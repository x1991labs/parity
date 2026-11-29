/**
 * Fixtures for the managed-execution tests: keys generated here (never from
 * the environment), the local DNS zone, and a stand-in for the executor that
 * signs its requests exactly as the crate does.
 *
 * The stand-in also carries out VERIFICATION PROBES, as the crate does
 * (`crates/parity-executor/src/probe.rs`; infra/executor/ARCHITECTURE.md §9).
 * `runProbe` below is the same decision table over an in-memory "internet"
 * (`standInWeb`), so nothing leaves the test process: it is for unit tests of
 * the control plane's half. The real binary carrying out real probes against
 * TLS stubs is tests/managed-e2e.test.ts. Nothing in src/ can make that
 * request at all.
 */
import { localDnsZone } from '../src/server/adapters/dns/index.ts';
import { safeEqual, sha256Hex } from '../src/server/crypto.ts';
import { classifyAnswer } from '../src/server/managed/address-policy.ts';
import { query } from '../src/server/db.ts';
import type { ManagedRunRow } from '../src/server/managed/runs.ts';
import {
  CONTEXT,
  EXECUTOR_PATH,
  PROBE_CAPABILITY,
  b64,
  ed25519PublicKey,
  fromUtf8,
  openEnvelope,
  openSealed,
  randomBytes,
  randomHex,
  signEnvelope,
  signRequest,
  unb64,
  utf8,
  x25519PublicKey,
  type Envelope,
  type ProbeFailure,
  type WireJob,
  type WireProbe,
  type WireProbeResult,
} from '../src/server/managed/wire.ts';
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
  resetStandInWeb();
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

// ---- what the stand-in executor can reach: an in-memory "internet" ----------------------------

export interface StandInResponse {
  status: number;
  /** Defaults to text/plain; null for no Content-Type at all. */
  contentType?: string | null;
  body?: string;
  headers?: Record<string, string>;
}

export interface StandInWeb {
  /** Host name → the addresses its lookup returns. A host that is not here does not resolve. */
  addresses: Map<string, string[]>;
  /** Hosts whose lookup fails (a resolver outage). */
  dnsDown: Set<string>;
  /** Exact URL → what answers there. `unreachable`: resolves, then nothing answers. A URL that is not here is a 404. */
  responses: Map<string, StandInResponse | 'unreachable' | 'tls'>;
  /** Every request the stand-in "sent", in order: the URL and the address it connected to. */
  requests: { url: string; address: string }[];
}

const web: StandInWeb = { addresses: new Map(), dnsDown: new Set(), responses: new Map(), requests: [] };
export const standInWeb = (): StandInWeb => web;
export function resetStandInWeb(): void {
  web.addresses.clear();
  web.dnsDown.clear();
  web.responses.clear();
  web.requests.length = 0;
}

export const PUBLIC_ADDRESS = '93.184.216.34';

/** Serves the HTTP token at the well-known URL, on a host with a public address, in the stand-in's internet. */
export function serveToken(destination: any, options: { address?: string | string[] } = {}): void {
  web.addresses.set(destination.host, options.address === undefined ? [PUBLIC_ADDRESS] : [options.address].flat());
  web.responses.set(destination.challenge.http.url, { status: 200, contentType: 'text/plain; charset=utf-8', body: `${destination.challenge.http.body}\n` });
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
  /** What the executor says it can do. Omitted: an executor that names no capability (one that predates probes). */
  capabilities?: string[];
}

export function pollBody(options: PollOptions = {}): string {
  return JSON.stringify({
    executor_id: options.executorId ?? EXECUTOR_ID,
    sent_at: options.sentAt ?? nowS(),
    nonce: options.nonce ?? randomHex(12),
    free_slots: options.freeSlots ?? 2,
    active: options.active ?? [],
    wait_s: options.waitS ?? 0,
    version: '0.1.0',
    // The crate names `probe` in every poll; the stand-in does only when a test asks it to, so that the
    // control plane's handling of an executor that names nothing stays tested.
    ...(options.capabilities ? { capabilities: options.capabilities } : {}),
  });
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

export function resultMessage(job: Pick<WireJob, 'job_id' | 'tenant_id' | 'nonce'> & Partial<Pick<WireJob, 'share'>>, options: ResultOptions = {}): Record<string, unknown> {
  // As the run process does (child.rs: `parity_engine::upload::disclose`): a report says how far it was reduced, and
  // that is the level the signed job asked for. A report that already says something is sent as it is.
  let report: unknown = options.report;
  const run = (report as { run?: Record<string, unknown> } | null | undefined)?.run;
  if (run && typeof run === 'object' && !('shared' in run) && job.share) report = { ...(report as object), run: { ...run, shared: job.share } };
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
    ...(report !== undefined ? { report } : {}),
  };
}

/** Delivers a message the way `ControlClient::post_result` does: a result envelope, inside a signed request. */
export function postResultMessage(keys: TestKeys, message: unknown, options: ResultOptions = {}): Promise<Result> {
  const envelope = signEnvelope('result', utf8(JSON.stringify(message)), options.envelopeSeed ?? options.seed ?? keys.executorSeed);
  return executorPost(keys, EXECUTOR_PATH.results, JSON.stringify(envelope), options);
}

export const postResult = (keys: TestKeys, job: Pick<WireJob, 'job_id' | 'tenant_id' | 'nonce'> & Partial<Pick<WireJob, 'share'>>, options: ResultOptions = {}): Promise<Result> =>
  postResultMessage(keys, resultMessage(job, options), options);

export const runRow = async (id: string): Promise<ManagedRunRow> => (await query<ManagedRunRow>('SELECT * FROM parity.managed_runs WHERE id = $1', [id]))[0]!;

/** Moves a dispatched run's hand-out into the past, so that a reported runner time fits inside the time since hand-out. */
export async function ageHandOut(id: string, ms: number): Promise<void> {
  await query('UPDATE parity.managed_runs SET handed_out_at = handed_out_at - $2 WHERE id = $1', [id, ms]);
}

// ---- verification probes: the stand-in executor's side ------------------------------------------

/** A poll from an executor that carries out probes. */
export const pollProbes = (keys: TestKeys, options: PollOptions = {}): Promise<Result> => poll(keys, { capabilities: [PROBE_CAPABILITY], ...options });

/** Verifies a probe envelope with the dispatch public key under the probe context, as the executor is to, and returns the probe. */
export function openProbe(keys: TestKeys, envelope: Envelope): WireProbe {
  const opened = openEnvelope('probe', envelope, [keys.dispatchPublic]);
  if (!opened.ok) throw new Error(`the probe envelope is not signed by the dispatch key under ${JSON.stringify(CONTEXT.probe)}: ${opened.code}`);
  return JSON.parse(fromUtf8(opened.payload)) as WireProbe;
}

const ASCII_WHITESPACE = /^[\t\n\f\r ]+|[\t\n\f\r ]+$/g;

/**
 * Carries out a probe against the stand-in's internet, by the crate's rules
 * (`probe.rs::carry_out`): build the URL from the origin and the challenge id; resolve
 * once and refuse the whole answer if any address is not public; connect to a
 * validated address; one GET, no redirect followed, no credentials; read at
 * most `max_body_bytes`; compare the SHA-256 of the trimmed body with the
 * expected digest in constant time. Report four facts and nothing else.
 */
export function runProbe(probe: WireProbe): Pick<WireProbeResult, 'answered' | 'matched' | 'address' | 'failure'> {
  const none = (failure: ProbeFailure): ReturnType<typeof runProbe> => ({ answered: false, matched: false, address: null, failure });
  const { host, port } = probe.origin;
  if (web.dnsDown.has(host)) return none('dns_unavailable');
  const addresses = web.addresses.get(host) ?? [];
  if (addresses.length === 0) return none('no_address');
  if (!classifyAnswer(addresses).public) return none('address_not_public');
  const address = addresses[0]!;
  const url = `https://${host}${port === 443 ? '' : `:${port}`}/.well-known/parity-challenge/${probe.challenge_id}`;
  web.requests.push({ url, address });
  const entry = web.responses.get(url) ?? { status: 404, body: 'not found' };
  if (entry === 'unreachable') return none('connect');
  if (entry === 'tls') return none('tls');
  const answered = (failure: ProbeFailure): ReturnType<typeof runProbe> => ({ answered: true, matched: false, address, failure });
  if (entry.status >= 300 && entry.status < 400) return answered('redirect');
  if (entry.status !== 200) return answered('http_status');
  const contentType = entry.contentType === undefined ? 'text/plain' : entry.contentType;
  if (!/^text\/plain\s*(;|$)/i.test(contentType ?? '')) return answered('content_type');
  const body = entry.body ?? '';
  if (utf8(body).length > probe.max_body_bytes) return answered('body_too_large');
  const matched = safeEqual(sha256Hex(body.replace(ASCII_WHITESPACE, '')), probe.expected_body_sha256);
  return matched ? { answered: true, matched: true, address, failure: 'none' } : answered('token_mismatch');
}

export function probeResultMessage(probe: WireProbe, facts: Pick<WireProbeResult, 'answered' | 'matched' | 'address' | 'failure'>, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    kind: 'probe_result',
    version: 1,
    probe_id: probe.probe_id,
    tenant_id: probe.tenant_id,
    executor_id: EXECUTOR_ID,
    nonce: probe.nonce,
    origin: probe.origin,
    challenge_id: probe.challenge_id,
    ...facts,
    ...overrides,
  };
}

export interface ProbeResultOptions extends ExecutorCallOptions {
  /** Sign the result envelope with another key than the request. */
  envelopeSeed?: Uint8Array;
  /** Sign the envelope under another context (a run's result presented as a probe's, say). */
  context?: keyof typeof CONTEXT;
}

/** Delivers a probe result: an envelope under the probe-result context, inside a signed request. */
export function postProbeResultMessage(keys: TestKeys, message: unknown, options: ProbeResultOptions = {}): Promise<Result> {
  const envelope = signEnvelope(options.context ?? 'probe_result', utf8(JSON.stringify(message)), options.envelopeSeed ?? options.seed ?? keys.executorSeed);
  return executorPost(keys, EXECUTOR_PATH.probeResults, JSON.stringify(envelope), options);
}

/** The stand-in executor's first poll: from here on the control plane knows an executor that carries out probes is connected. */
export async function connectProbeExecutor(keys: TestKeys): Promise<void> {
  const res = await pollProbes(keys);
  if (res.status !== 204 && res.status !== 200) throw new Error(`the stand-in executor's poll failed: ${res.status} ${JSON.stringify(res.body)}`);
}

/** One round of the stand-in executor: collect the probes on offer, carry each out, deliver each result. */
export async function executorRound(keys: TestKeys): Promise<{ probe: WireProbe; facts: ReturnType<typeof runProbe>; ack: Result }[]> {
  const res = await pollProbes(keys);
  const done = [];
  for (const envelope of (res.body?.probes ?? []) as Envelope[]) {
    const probe = openProbe(keys, envelope);
    const facts = runProbe(probe);
    done.push({ probe, facts, ack: await postProbeResultMessage(keys, probeResultMessage(probe, facts)) });
  }
  return done;
}

export const destinationOf = async (who: Actor, id: string): Promise<any> =>
  (await call('GET', destinationsPath(who), { cookie: who.cookie })).body.destinations.find((d: any) => d.id === id);

/**
 * A check by the well-known HTTP method, start to finish: the control plane
 * accepts it (202), the stand-in executor carries it out, and the destination
 * is read back. Returns the destination as it is afterwards.
 */
export async function httpCheck(keys: TestKeys, who: Actor, id: string): Promise<{ accepted: Result; destination: any }> {
  await connectProbeExecutor(keys);
  const accepted = await check(who, id);
  if (accepted.status === 202) await executorRound(keys);
  return { accepted, destination: await destinationOf(who, id) };
}

/** A destination verified by the well-known HTTP method through the stand-in executor. */
export async function verifiedByHttp(keys: TestKeys, who: Actor, url: string): Promise<any> {
  const destination = await challenge(who, url, 'http');
  serveToken(destination);
  const { accepted, destination: after } = await httpCheck(keys, who, destination.id);
  if (accepted.status !== 202 || after.status !== 'verified') throw new Error(`HTTP verification failed: ${accepted.status} ${JSON.stringify(accepted.body)} → ${JSON.stringify(after)}`);
  return after;
}

export const probeRows = (): Promise<any[]> => query('SELECT * FROM parity.managed_probes ORDER BY created_at, id');
