/**
 * The executor's wire format, as `crates/parity-executor` defines it
 * (`job.rs`, `control.rs`, `keys.rs`): envelopes, Ed25519 signatures with a
 * context per message kind, key identifiers, and credentials sealed to the
 * executor's X25519 key (libsodium's `crypto_box_seal`).
 *
 * Byte-level compatibility is pinned by tests/managed-wire.test.ts against
 * vectors generated from the crate (tests/fixtures/executor).
 *
 * Pure JavaScript (@noble/curves, @noble/ciphers, @noble/hashes): no native
 * module, no WebCrypto algorithm that a Workers isolate might lack. Nothing in
 * this module reads the environment, the database or the network.
 */
import { hsalsa, secretbox } from '@noble/ciphers/salsa.js';
import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { blake2b } from '@noble/hashes/blake2.js';
import { sha256 } from '@noble/hashes/sha2.js';

export const JOB_VERSION = 1;
export const RESULT_VERSION = 1;
/** The context each kind of message is signed under. A signed cancellation is never a job. */
export const CONTEXT = {
  job: 'parity-executor/job/v1\n',
  cancel: 'parity-executor/cancel/v1\n',
  result: 'parity-executor/result/v1\n',
  request: 'parity-executor/request/v1\n',
  // Verification probes (`job.rs::PROBE_CONTEXT`, `PROBE_RESULT_CONTEXT`). Their own contexts: a signed probe
  // is never a job, and a probe result is never a run's result.
  probe: 'parity-executor/probe/v1\n',
  probe_result: 'parity-executor/probe-result/v1\n',
} as const;
export type ContextKind = keyof typeof CONTEXT;

/** The paths the executor signs. They are protocol names, not this application's route paths. */
export const EXECUTOR_PATH = {
  poll: '/v1/executor/poll',
  progress: '/v1/executor/progress',
  results: '/v1/executor/results',
  /** `control.rs::PROBE_RESULT_PATH`: where a probe's signed result is delivered. */
  probeResults: '/v1/executor/probe-results',
} as const;

/** `control.rs::PROBE_CAPABILITY`: what an executor that carries out verification probes names in the `capabilities` of its poll. */
export const PROBE_CAPABILITY = 'probe';

/** `job.rs`: longest time between a job being issued and expiring, and the tolerated clock difference. */
export const MAX_JOB_LIFETIME_S = 15 * 60;
export const CLOCK_LEEWAY_S = 60;
/** `job.rs`: the largest signed payload an executor accepts. */
export const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
export const utf8 = (text: string): Uint8Array => encoder.encode(text);
/** Strict UTF-8; throws on anything else. */
export const fromUtf8 = (bytes: Uint8Array): string => decoder.decode(bytes);

const toHex = (bytes: Uint8Array): string => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export const hex = toHex;

/** Standard base64 with padding, as the crate writes it. */
export function b64(bytes: Uint8Array): string {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

/** Strict standard base64 (surrounding whitespace allowed, as the crate allows). null when it is not. */
export function unb64(text: string): Uint8Array | null {
  const trimmed = text.trim();
  if (trimmed.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(trimmed)) return null;
  try {
    const binary = atob(trimmed);
    const out = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
    // Refuse non-canonical encodings (stray bits in the last quantum), as a strict decoder does.
    return b64(out) === trimmed ? out : null;
  } catch {
    return null;
  }
}

/** A 32-byte key from base64, or an error naming what was wrong (never the value). */
export function keyBytes(text: string, what: string): Uint8Array {
  const bytes = unb64(text);
  if (!bytes) throw new Error(`${what}: not valid base64`);
  if (bytes.length !== 32) throw new Error(`${what}: expected 32 bytes`);
  return bytes;
}

/** `keys.rs::key_id`: the first 16 hex digits of the SHA-256 of a public key. */
export const keyId = (publicKey: Uint8Array): string => toHex(sha256(publicKey).subarray(0, 8));
export const sha256Hex = (bytes: Uint8Array): string => toHex(sha256(bytes));

export const ed25519PublicKey = (seed: Uint8Array): Uint8Array => ed25519.getPublicKey(seed);
export const x25519PublicKey = (secret: Uint8Array): Uint8Array => x25519.getPublicKey(secret);

export function randomBytes(length: number): Uint8Array {
  return crypto.getRandomValues(new Uint8Array(length));
}
export const randomHex = (bytes: number): string => toHex(randomBytes(bytes));

// ---- envelopes -------------------------------------------------------------------------

/** A signed message. `payload` is base64 of the exact bytes that were signed. */
export interface Envelope {
  key_id: string;
  payload: string;
  signature: string;
}

function signingInput(context: string, payload: Uint8Array): Uint8Array {
  const prefix = utf8(context);
  const input = new Uint8Array(prefix.length + payload.length);
  input.set(prefix, 0);
  input.set(payload, prefix.length);
  return input;
}

/** `job.rs::sign`. `seed` is the 32-byte Ed25519 private key. Deterministic, like the crate. */
export function signEnvelope(kind: ContextKind, payload: Uint8Array, seed: Uint8Array): Envelope {
  return {
    key_id: keyId(ed25519.getPublicKey(seed)),
    payload: b64(payload),
    signature: b64(ed25519.sign(signingInput(CONTEXT[kind], payload), seed)),
  };
}

export type OpenFailure = 'malformed' | 'too_large' | 'unknown_key' | 'bad_signature';
export type Opened = { ok: true; payload: Uint8Array; keyId: string } | { ok: false; code: OpenFailure };

function verify(signature: Uint8Array, message: Uint8Array, publicKey: Uint8Array): boolean {
  try {
    // zip215: false is RFC 8032 verification, the strict rule the crate applies (`verify_strict`).
    return ed25519.verify(signature, message, publicKey, { zip215: false });
  } catch {
    return false;
  }
}

/** `job.rs::open`: verifies an envelope against pinned public keys and returns the signed bytes. */
export function openEnvelope(kind: ContextKind, envelope: Envelope, publicKeys: readonly Uint8Array[], maxPayloadBytes = MAX_PAYLOAD_BYTES): Opened {
  if (typeof envelope?.key_id !== 'string' || typeof envelope.payload !== 'string' || typeof envelope.signature !== 'string') return { ok: false, code: 'malformed' };
  if (envelope.payload.length > Math.floor(maxPayloadBytes / 3) * 4 + 4) return { ok: false, code: 'too_large' };
  const key = publicKeys.find((candidate) => keyId(candidate) === envelope.key_id);
  if (!key) return { ok: false, code: 'unknown_key' };
  const payload = unb64(envelope.payload);
  if (!payload) return { ok: false, code: 'malformed' };
  const signature = unb64(envelope.signature);
  if (!signature || signature.length !== 64) return { ok: false, code: 'bad_signature' };
  if (!verify(signature, signingInput(CONTEXT[kind], payload), key)) return { ok: false, code: 'bad_signature' };
  return { ok: true, payload, keyId: envelope.key_id };
}

/** `control.rs::request_signing_payload`: what a request signature covers. */
export function requestSigningPayload(method: string, path: string, body: Uint8Array): Uint8Array {
  const head = utf8(`${method} ${path}\n`);
  const out = new Uint8Array(head.length + body.length);
  out.set(head, 0);
  out.set(body, head.length);
  return out;
}

/** Verifies the `x-parity-key-id` / `x-parity-signature` pair of an executor request. */
export function verifyRequest(input: { method: string; path: string; body: Uint8Array; keyId: string | null; signature: string | null }, publicKeys: readonly Uint8Array[]): boolean {
  if (!input.keyId || !input.signature) return false;
  const key = publicKeys.find((candidate) => keyId(candidate) === input.keyId);
  if (!key) return false;
  const signature = unb64(input.signature);
  if (!signature || signature.length !== 64) return false;
  return verify(signature, signingInput(CONTEXT.request, requestSigningPayload(input.method, input.path, input.body)), key);
}

/** What the executor does to its own requests; here for tests and the local stand-in executor. */
export function signRequest(method: string, path: string, body: Uint8Array, seed: Uint8Array): { keyId: string; signature: string } {
  const envelope = signEnvelope('request', requestSigningPayload(method, path, body), seed);
  return { keyId: envelope.key_id, signature: envelope.signature };
}

// ---- sealed credentials (crypto_box_seal: X25519, XSalsa20-Poly1305, BLAKE2b nonce) ----------

const SIGMA = new Uint32Array(new Uint8Array(utf8('expand 32-byte k')).buffer);

/** `crypto_box_beforenm`: HSalsa20 of the X25519 shared secret with a zero input. */
function boxKey(secret: Uint8Array, theirPublic: Uint8Array): Uint8Array {
  const shared = new Uint8Array(32);
  shared.set(x25519.getSharedSecret(secret, theirPublic));
  const out = new Uint8Array(32);
  hsalsa(SIGMA, new Uint32Array(shared.buffer), new Uint32Array(4), new Uint32Array(out.buffer));
  shared.fill(0);
  return out;
}

const sealNonce = (ephemeralPublic: Uint8Array, recipientPublic: Uint8Array): Uint8Array => {
  const both = new Uint8Array(64);
  both.set(ephemeralPublic, 0);
  both.set(recipientPublic, 32);
  return blake2b(both, { dkLen: 24 });
};

export const SEAL_OVERHEAD = 32 + 16;

/**
 * Seals `plaintext` to `recipientPublic`. Only the holder of the matching
 * X25519 private key can open it; the sender keeps nothing that can.
 * Output: ephemeral public key (32) | Poly1305 tag (16) | ciphertext.
 */
export function seal(recipientPublic: Uint8Array, plaintext: Uint8Array): Uint8Array {
  const ephemeralSecret = randomBytes(32);
  const ephemeralPublic = x25519.getPublicKey(ephemeralSecret);
  const key = boxKey(ephemeralSecret, recipientPublic);
  const boxed = secretbox(key, sealNonce(ephemeralPublic, recipientPublic)).seal(plaintext);
  ephemeralSecret.fill(0);
  key.fill(0);
  const out = new Uint8Array(32 + boxed.length);
  out.set(ephemeralPublic, 0);
  out.set(boxed, 32);
  return out;
}

/** The executor's half. The control plane never holds a sealing private key; tests do. */
export function openSealed(recipientSecret: Uint8Array, sealed: Uint8Array): Uint8Array | null {
  if (sealed.length < SEAL_OVERHEAD) return null;
  const ephemeralPublic = sealed.subarray(0, 32);
  const recipientPublic = x25519.getPublicKey(recipientSecret);
  const key = boxKey(recipientSecret, ephemeralPublic);
  try {
    return secretbox(key, sealNonce(ephemeralPublic, recipientPublic)).open(sealed.subarray(32));
  } catch {
    return null;
  } finally {
    key.fill(0);
  }
}

// ---- messages ----------------------------------------------------------------------------

/** `destination.rs::Destination`. Scope: exactly this scheme, host and port. */
export interface WireDestination {
  scheme: 'https' | 'http';
  host: string;
  port: number;
  /** Unix seconds. */
  verified_until: number;
  method?: 'dns' | 'http';
}

/** `limits.rs::Limits`. */
export interface WireLimits {
  max_duration_ms: number;
  max_requests: number;
  max_response_bytes: number;
  max_total_response_bytes: number;
  max_scenarios: number;
  concurrency: number;
  requests_per_second: number;
  request_timeout_ms: number;
}

export interface WirePlan {
  config: string;
  files: Record<string, string>;
}

/** `job.rs::Job`. */
export interface WireJob {
  version: number;
  job_id: string;
  tenant_id: string;
  executor_id: string;
  issued_at: number;
  expires_at: number;
  nonce: string;
  destinations: WireDestination[];
  limits: WireLimits;
  allow_mutations: boolean;
  /** `job.rs::Job.share`: how much of what the two environments returned the report carries. Required. */
  share: WireShare;
  plan: WirePlan;
  sealed_credentials?: string;
}

/**
 * The engine's disclosure levels (`parity_engine::report::Disclosure`), which
 * the executor applies in the run process before the report leaves it:
 * `full`, `differences` (what differed, with the differing values, and nothing
 * else the APIs returned), `outline` (where things differed, no returned value).
 */
export type WireShare = 'full' | 'differences' | 'outline';
export const SHARE_LEVELS: readonly WireShare[] = ['full', 'differences', 'outline'];

const sortedRecord = (record: Record<string, string>): Record<string, string> =>
  Object.fromEntries(Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)).map((key) => [key, record[key]!]));

/**
 * The bytes of a job, with every key in the order the crate's own serialiser
 * writes it (struct order; maps sorted). The executor does not need that
 * order — it verifies the bytes it receives — but producing the same bytes
 * as the crate for the same job is what the vector test pins, and it means
 * no field can be missing, extra or misnamed (`deny_unknown_fields`).
 */
export function jobPayload(job: WireJob): Uint8Array {
  const ordered = {
    version: job.version,
    job_id: job.job_id,
    tenant_id: job.tenant_id,
    executor_id: job.executor_id,
    issued_at: job.issued_at,
    expires_at: job.expires_at,
    nonce: job.nonce,
    destinations: job.destinations.map((d) => ({
      scheme: d.scheme,
      host: d.host,
      port: d.port,
      verified_until: d.verified_until,
      ...(d.method ? { method: d.method } : {}),
    })),
    limits: {
      max_duration_ms: job.limits.max_duration_ms,
      max_requests: job.limits.max_requests,
      max_response_bytes: job.limits.max_response_bytes,
      max_total_response_bytes: job.limits.max_total_response_bytes,
      max_scenarios: job.limits.max_scenarios,
      concurrency: job.limits.concurrency,
      requests_per_second: job.limits.requests_per_second,
      request_timeout_ms: job.limits.request_timeout_ms,
    },
    allow_mutations: job.allow_mutations,
    share: job.share,
    plan: { config: job.plan.config, files: sortedRecord(job.plan.files) },
    ...(job.sealed_credentials ? { sealed_credentials: job.sealed_credentials } : {}),
  };
  return utf8(JSON.stringify(ordered));
}

/** `job.rs::Cancel`. */
export interface WireCancel {
  version: number;
  job_id: string;
  executor_id: string;
  issued_at: number;
  expires_at: number;
}

export function cancelPayload(cancel: WireCancel): Uint8Array {
  return utf8(JSON.stringify({ version: cancel.version, job_id: cancel.job_id, executor_id: cancel.executor_id, issued_at: cancel.issued_at, expires_at: cancel.expires_at }));
}

/**
 * `job.rs::SealedCredentials`: the plaintext inside the sealed box. It repeats
 * the job id, tenant id and nonce, and the executor refuses a box whose three
 * values differ from the signed job, so a box cannot be moved to another job.
 * The returned buffer holds the credential values: wipe it after sealing.
 */
export function credentialsPlaintext(input: { jobId: string; tenantId: string; nonce: string; values: Record<string, string> }): Uint8Array {
  return utf8(JSON.stringify({ job_id: input.jobId, tenant_id: input.tenantId, nonce: input.nonce, values: sortedRecord(input.values) }));
}

/** `job.rs::valid_id`. */
export const validWireId = (id: string): boolean => /^[A-Za-z0-9_-]{1,64}$/.test(id);
/** A credential name the executor accepts (`job.rs::unseal`). */
export const validCredentialName = (name: string): boolean => /^[A-Za-z0-9_]{1,64}$/.test(name);

// ---- verification probes (`job.rs::Probe`, `probe.rs`, `supervisor.rs::ProbeResult`) --------------
//
// A probe asks the executor for ONE request: `GET https://<host>[:<port>]/.well-known/parity-challenge/<challenge_id>`,
// through the same egress guard as every request of a run (name rules, the address validated in the
// lookup the connection uses, no redirect followed, no proxy). The executor builds the URL itself from
// the origin and the challenge id: a probe carries no URL, no path, no header and NO CREDENTIAL, and has
// no field that could hold one. It carries the SHA-256 of the token, not the token: the executor hashes
// the body it read and compares the two digests in constant time.
//
// The result says four things and nothing else about the response: whether anything answered, whether
// the body was the token, the address that was validated and connected to, and a failure class. No
// status code, no header, no byte of the body. It repeats the probe's identifiers so that it can be
// matched to exactly one probe.

export const PROBE_VERSION = 1;
/** `job.rs::MAX_PROBE_TIMEOUT_MS` is 10 000 and `MAX_PROBE_BODY_BYTES` 4 096: the executor caps what is asked for here. */
export const PROBE_TIMEOUT_MS = 5_000;
/** A token is about a hundred characters; a body longer than this is not one. */
export const PROBE_MAX_BODY_BYTES = 1024;

export interface WireProbeOrigin {
  scheme: 'https';
  host: string;
  port: number;
}

/** The signed probe (context `parity-executor/probe/v1`). */
export interface WireProbe {
  version: number;
  probe_id: string;
  /** The organisation the probe is for. */
  tenant_id: string;
  executor_id: string;
  /** Unix seconds. */
  issued_at: number;
  expires_at: number;
  nonce: string;
  origin: WireProbeOrigin;
  challenge_id: string;
  /** Lower-case hex SHA-256 of the token, which the body must equal once surrounding ASCII whitespace is removed. */
  expected_body_sha256: string;
  timeout_ms: number;
  max_body_bytes: number;
}

/** The bytes of a probe, keys in the order the crate's struct declares them (pinned by the vector test). */
export function probePayload(probe: WireProbe): Uint8Array {
  return utf8(
    JSON.stringify({
      version: probe.version,
      probe_id: probe.probe_id,
      tenant_id: probe.tenant_id,
      executor_id: probe.executor_id,
      issued_at: probe.issued_at,
      expires_at: probe.expires_at,
      nonce: probe.nonce,
      origin: { scheme: probe.origin.scheme, host: probe.origin.host, port: probe.origin.port },
      challenge_id: probe.challenge_id,
      expected_body_sha256: probe.expected_body_sha256,
      timeout_ms: probe.timeout_ms,
      max_body_bytes: probe.max_body_bytes,
    }),
  );
}

/**
 * Why a probe did not match. `none` only with `matched: true`.
 *
 *   before anything was sent     destination_refused · no_address · address_not_public · dns_unavailable
 *   nothing answered             connect · tls · timeout
 *   something answered           redirect · http_status · content_type · body_too_large · token_mismatch
 *   the executor's own failure   executor
 */
export const PROBE_FAILURES = [
  'none',
  'destination_refused',
  'no_address',
  'address_not_public',
  'dns_unavailable',
  'connect',
  'tls',
  'timeout',
  'redirect',
  'http_status',
  'content_type',
  'body_too_large',
  'token_mismatch',
  'executor',
] as const;
export type ProbeFailure = (typeof PROBE_FAILURES)[number];

/** The signed result (context `parity-executor/probe-result/v1`). Every field is listed; there are no others. */
export interface WireProbeResult {
  kind: 'probe_result';
  version: number;
  probe_id: string;
  tenant_id: string;
  executor_id: string;
  nonce: string;
  origin: WireProbeOrigin;
  challenge_id: string;
  /** An HTTP response was received from the origin (whatever it was). */
  answered: boolean;
  /** The body, less surrounding ASCII whitespace, had the expected SHA-256; compared in constant time by the executor. */
  matched: boolean;
  /** The address that was validated and connected to, in its plain text form. Null when no connection was made. */
  address: string | null;
  failure: ProbeFailure;
}
