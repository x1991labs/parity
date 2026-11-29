/**
 * The control plane speaks the executor's wire format, byte for byte.
 *
 * tests/fixtures/executor/vectors.json was written by a small program that
 * links `crates/parity-executor` as it is and uses the crate's own `sign`,
 * `seal_credentials` and serde definitions (tests/fixtures/executor/README.md).
 * Nothing here needs cargo. The opposite direction — the crate accepting what
 * this code signs and seals — is tests/managed-e2e.test.ts.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, test } from 'vitest';
import {
  CONTEXT,
  EXECUTOR_PATH,
  PROBE_CAPABILITY,
  PROBE_FAILURES,
  b64,
  cancelPayload,
  credentialsPlaintext,
  ed25519PublicKey,
  fromUtf8,
  jobPayload,
  keyBytes,
  keyId,
  openEnvelope,
  openSealed,
  probePayload,
  seal,
  sha256Hex,
  signEnvelope,
  signRequest,
  unb64,
  utf8,
  verifyRequest,
  x25519PublicKey,
  type Envelope,
  type WireJob,
  type WireProbe,
} from '../src/server/managed/wire.ts';
import { CHECK_ASKED_NOTHING, CREDENTIALS_NOT_CHECKED, credentialCheck } from '../src/server/managed/executor.ts';
import { probeResultSchema } from '../src/server/managed/probe-dispatch.ts';

const V = JSON.parse(readFileSync(new URL('./fixtures/executor/vectors.json', import.meta.url), 'utf8'));
const dispatchSeed = keyBytes(V.keys.dispatch.seed, 'dispatch');
const dispatchPublic = keyBytes(V.keys.dispatch.public, 'dispatch public');
const executorSeed = keyBytes(V.keys.executor.seed, 'executor');
const executorPublic = keyBytes(V.keys.executor.public, 'executor public');
const sealingSecret = keyBytes(V.keys.sealing.secret, 'sealing');
const sealingPublic = keyBytes(V.keys.sealing.public, 'sealing public');

describe('constants are the crate\'s', () => {
  test('signing contexts, protocol paths and the probe capability', () => {
    // Every context and path, probes included, is pinned against the crate's own vectors, exactly.
    expect(CONTEXT).toEqual(V.contexts);
    expect(EXECUTOR_PATH).toEqual(V.paths);
    expect(PROBE_CAPABILITY).toBe(V.probe_capability);
    // No two kinds of message share a context: one can never be presented as another.
    expect(new Set(Object.values(CONTEXT)).size).toBe(6);
    // The failure classes, in the crate's spelling and order.
    expect([...PROBE_FAILURES]).toEqual(V.probe_failures);
  });

  test('the probe payload: keys in declared order, no field for a credential, a URL or a path', () => {
    const payload = probePayload({ version: 1, probe_id: 'prb_1', tenant_id: 'org_1', executor_id: 'exec-1', issued_at: 10, expires_at: 70, nonce: 'n'.repeat(32), origin: { scheme: 'https', host: 'a.vercel.app', port: 443 }, challenge_id: 'c'.repeat(32), expected_body_sha256: 'e'.repeat(64), timeout_ms: 5000, max_body_bytes: 1024 });
    expect(fromUtf8(payload)).toBe(
      `{"version":1,"probe_id":"prb_1","tenant_id":"org_1","executor_id":"exec-1","issued_at":10,"expires_at":70,"nonce":"${'n'.repeat(32)}","origin":{"scheme":"https","host":"a.vercel.app","port":443},"challenge_id":"${'c'.repeat(32)}","expected_body_sha256":"${'e'.repeat(64)}","timeout_ms":5000,"max_body_bytes":1024}`,
    );
    // Anything else put on the object does not reach the signed bytes.
    const smuggled = probePayload({ ...JSON.parse(fromUtf8(payload)), sealed_credentials: 'x', path: '/admin', headers: { authorization: 'Bearer x' } } as never);
    expect(fromUtf8(smuggled)).toBe(fromUtf8(payload));
  });
});

describe('keys', () => {
  test('public keys and key ids are derived as the crate derives them', () => {
    expect(b64(ed25519PublicKey(dispatchSeed))).toBe(V.keys.dispatch.public);
    expect(b64(ed25519PublicKey(executorSeed))).toBe(V.keys.executor.public);
    expect(b64(x25519PublicKey(sealingSecret))).toBe(V.keys.sealing.public);
    expect(keyId(dispatchPublic)).toBe(V.keys.dispatch.key_id);
    expect(keyId(executorPublic)).toBe(V.keys.executor.key_id);
  });

  test('base64 is strict standard base64', () => {
    expect(unb64('AQID')).toEqual(new Uint8Array([1, 2, 3]));
    expect(unb64(' AQID\n')).toEqual(new Uint8Array([1, 2, 3]));
    for (const bad of ['AQI', 'AQ-D', 'AQ_D', 'AQID=', 'A', 'AR==', '!!!!']) expect(unb64(bad), bad).toBeNull();
    expect(() => keyBytes('AQID', 'key')).toThrow(/32 bytes/);
    expect(() => keyBytes('not base64!', 'key')).toThrow(/base64/);
  });
});

describe('a job', () => {
  test('serialises to the same bytes as the crate, non-ASCII and escapes included', () => {
    const job = V.job.value as WireJob;
    expect(fromUtf8(jobPayload(job))).toBe(V.job.payload_utf8);
    // How much of the responses the report carries is part of the signed job, after `allow_mutations`.
    expect(job.share).toBe('differences');
    expect(V.job.payload_utf8).toContain('"allow_mutations":false,"share":"differences","plan":{');
    // Key order of the input does not matter: the output order is the crate's.
    const shuffled = Object.fromEntries(Object.entries(job).reverse()) as unknown as WireJob;
    shuffled.plan = { files: Object.fromEntries(Object.entries(job.plan.files).reverse()), config: job.plan.config };
    expect(fromUtf8(jobPayload(shuffled))).toBe(V.job.payload_utf8);
  });

  test('is signed to the same envelope as the crate signs: key id, payload and signature', () => {
    const envelope = signEnvelope('job', jobPayload(V.job.value), dispatchSeed);
    expect(envelope).toEqual(V.job.envelope);
    // What the executor reports when it rejects a dispatch: SHA-256 of the payload text.
    expect(sha256Hex(utf8(envelope.payload))).toBe(V.job.payload_sha256);
  });

  test('a cancellation is signed to the same envelope as the crate signs', () => {
    expect(fromUtf8(cancelPayload(V.cancel.value))).toBe(V.cancel.payload_utf8);
    expect(signEnvelope('cancel', cancelPayload(V.cancel.value), dispatchSeed)).toEqual(V.cancel.envelope);
  });

  test('the crate\'s signatures verify, and only under their own context and key', () => {
    const opened = openEnvelope('job', V.job.envelope, [executorPublic, dispatchPublic]);
    expect(opened.ok && fromUtf8(opened.payload)).toBe(V.job.payload_utf8);
    expect(openEnvelope('cancel', V.job.envelope, [dispatchPublic])).toEqual({ ok: false, code: 'bad_signature' });
    expect(openEnvelope('job', V.cancel.envelope, [dispatchPublic])).toEqual({ ok: false, code: 'bad_signature' });
    expect(openEnvelope('job', V.job.envelope, [executorPublic])).toEqual({ ok: false, code: 'unknown_key' });
    // Claiming the trusted key's id while signing with another key.
    const forged: Envelope = { ...signEnvelope('job', jobPayload(V.job.value), executorSeed), key_id: V.keys.dispatch.key_id };
    expect(openEnvelope('job', forged, [dispatchPublic])).toEqual({ ok: false, code: 'bad_signature' });
  });

  test('any change to a signed envelope is refused', () => {
    const original = V.job.envelope as Envelope;
    const altered = { ...(V.job.value as WireJob), tenant_id: 'org_other' };
    expect(openEnvelope('job', { ...original, payload: b64(jobPayload(altered)) }, [dispatchPublic])).toEqual({ ok: false, code: 'bad_signature' });
    const bytes = unb64(original.signature)!;
    bytes[5]! ^= 1;
    expect(openEnvelope('job', { ...original, signature: b64(bytes) }, [dispatchPublic])).toEqual({ ok: false, code: 'bad_signature' });
    expect(openEnvelope('job', { ...original, signature: '' }, [dispatchPublic])).toEqual({ ok: false, code: 'bad_signature' });
    expect(openEnvelope('job', { ...original, payload: '***' }, [dispatchPublic])).toEqual({ ok: false, code: 'malformed' });
    expect(openEnvelope('job', { ...original, payload: 'A'.repeat(64) }, [dispatchPublic], 16)).toEqual({ ok: false, code: 'too_large' });
    expect(openEnvelope('job', {} as Envelope, [dispatchPublic])).toEqual({ ok: false, code: 'malformed' });
    expect(openEnvelope('job', original, [dispatchPublic]).ok).toBe(true);
  });
});

describe('executor requests', () => {
  test('the crate\'s poll, progress and result requests verify against the executor\'s key', () => {
    for (const name of ['poll', 'progress', 'result'] as const) {
      const request = V.requests[name];
      const input = { method: 'POST', path: request.path, body: utf8(request.body), keyId: request.headers['x-parity-key-id'], signature: request.headers['x-parity-signature'] };
      expect(verifyRequest(input, [executorPublic]), name).toBe(true);
      // The same signature under another path, another method, another body or another key is refused.
      expect(verifyRequest({ ...input, path: EXECUTOR_PATH.results === request.path ? EXECUTOR_PATH.poll : EXECUTOR_PATH.results }, [executorPublic]), name).toBe(false);
      expect(verifyRequest({ ...input, method: 'GET' }, [executorPublic])).toBe(false);
      expect(verifyRequest({ ...input, body: utf8(`${request.body} `) }, [executorPublic])).toBe(false);
      expect(verifyRequest(input, [dispatchPublic])).toBe(false);
      expect(verifyRequest({ ...input, signature: null }, [executorPublic])).toBe(false);
      expect(verifyRequest({ ...input, keyId: null }, [executorPublic])).toBe(false);
    }
  });

  test('a request signed here carries the same headers as one signed by the crate', () => {
    const request = V.requests.poll;
    expect(signRequest('POST', request.path, utf8(request.body), executorSeed)).toEqual({
      keyId: request.headers['x-parity-key-id'],
      signature: request.headers['x-parity-signature'],
    });
  });

  test('a request signature is not a result signature and a result is not a job', () => {
    const result = V.result.envelope as Envelope;
    const opened = openEnvelope('result', result, [executorPublic], 64 * 1024 * 1024);
    expect(opened.ok && fromUtf8(opened.payload)).toBe(V.result.payload_utf8);
    expect(openEnvelope('job', result, [executorPublic]).ok).toBe(false);
    expect(openEnvelope('request', result, [executorPublic]).ok).toBe(false);
    expect(openEnvelope('result', result, [dispatchPublic])).toEqual({ ok: false, code: 'unknown_key' });
    const rejection = openEnvelope('result', V.rejection.envelope, [executorPublic]);
    expect(rejection.ok && JSON.parse(fromUtf8(rejection.payload))).toMatchObject({ kind: 'rejection', code: 'issued_before_start', payload_sha256: V.job.payload_sha256 });
  });
});

describe('a run\'s result', () => {
  test('the crate says "the credential check asked nothing" in the word this side reads', () => {
    // The result in the vectors is one whose run process found no read in the plan that the engine's check
    // could use (crates/parity-executor child.rs::CredentialCheckNote::NothingToAsk, serialised by the crate).
    const result = JSON.parse(V.result.payload_utf8);
    expect(result.credential_check).toBe(CHECK_ASKED_NOTHING);
    // Read as this application reads it: the report states nothing about a check, so the record says "not checked".
    expect(credentialCheck(result.report, result.credential_check)).toEqual({ baseline: 'not_checked', candidate: 'not_checked', message: CREDENTIALS_NOT_CHECKED });
  });
});

describe('sealed credentials', () => {
  test('a box sealed by the crate opens here to the crate\'s plaintext', () => {
    const opened = openSealed(sealingSecret, unb64(V.sealed_job.sealed_credentials)!);
    expect(opened && fromUtf8(opened)).toBe(V.sealed_job.plaintext_utf8);
  });

  test('the plaintext written here is the crate\'s, byte for byte', () => {
    const expected = JSON.parse(V.sealed_job.plaintext_utf8);
    const values = Object.fromEntries(Object.entries(expected.values as Record<string, string>).reverse());
    expect(fromUtf8(credentialsPlaintext({ jobId: expected.job_id, tenantId: expected.tenant_id, nonce: expected.nonce, values }))).toBe(V.sealed_job.plaintext_utf8);
  });

  test('a box sealed here opens with the private key and with nothing else, and never repeats', () => {
    const plaintext = utf8('{"values":{"T":"tok_SECRET"}}');
    const a = seal(sealingPublic, plaintext);
    const b = seal(sealingPublic, plaintext);
    expect(b64(a)).not.toBe(b64(b));
    expect(a.length).toBe(plaintext.length + 48);
    expect(fromUtf8(openSealed(sealingSecret, a)!)).toBe('{"values":{"T":"tok_SECRET"}}');
    expect(Buffer.from(a).includes(Buffer.from('tok_SECRET'))).toBe(false);
    expect(openSealed(dispatchSeed, a)).toBeNull();
    const tampered = Uint8Array.from(a);
    tampered[40]! ^= 1;
    expect(openSealed(sealingSecret, tampered)).toBeNull();
    expect(openSealed(sealingSecret, a.subarray(0, 20))).toBeNull();
  });
});

describe('a verification probe', () => {
  const probe = V.probe.value as WireProbe;

  test('serialises to the same bytes as the crate, and is signed to the same envelope', () => {
    expect(fromUtf8(probePayload(probe))).toBe(V.probe.payload_utf8);
    // Key order is this module's, not the input's.
    const shuffled = Object.fromEntries(Object.entries(probe).reverse()) as unknown as WireProbe;
    expect(fromUtf8(probePayload(shuffled))).toBe(V.probe.payload_utf8);
    const envelope = signEnvelope('probe', probePayload(probe), dispatchSeed);
    expect(envelope).toEqual(V.probe.envelope);
    // What a rejection of this probe would name.
    expect(sha256Hex(utf8(envelope.payload))).toBe(V.probe.payload_sha256);
  });

  test('the crate\'s probe verifies only as a probe, and only under the dispatch key', () => {
    const envelope = V.probe.envelope as Envelope;
    const opened = openEnvelope('probe', envelope, [dispatchPublic]);
    expect(opened.ok && fromUtf8(opened.payload)).toBe(V.probe.payload_utf8);
    for (const kind of ['job', 'cancel', 'result', 'request', 'probe_result'] as const) {
      expect(openEnvelope(kind, envelope, [dispatchPublic]), kind).toEqual({ ok: false, code: 'bad_signature' });
    }
    expect(openEnvelope('probe', envelope, [executorPublic])).toEqual({ ok: false, code: 'unknown_key' });
    // And a job is not a probe.
    expect(openEnvelope('probe', V.job.envelope as Envelope, [dispatchPublic])).toEqual({ ok: false, code: 'bad_signature' });
  });

  test('the crate\'s probe results verify under the probe-result context only, and are exactly what this side accepts', () => {
    for (const vector of [V.probe_result, V.probe_result_refused]) {
      const envelope = vector.envelope as Envelope;
      const opened = openEnvelope('probe_result', envelope, [executorPublic]);
      expect(opened.ok && fromUtf8(opened.payload)).toBe(vector.payload_utf8);
      // Not a run's result, not a request, not anything the control plane signs.
      for (const kind of ['job', 'cancel', 'result', 'request', 'probe'] as const) {
        expect(openEnvelope(kind, envelope, [executorPublic]), kind).toEqual({ ok: false, code: 'bad_signature' });
      }
      expect(openEnvelope('probe_result', envelope, [dispatchPublic])).toEqual({ ok: false, code: 'unknown_key' });
      // The strict schema the route applies: the crate's own serialisation passes it, with nothing dropped.
      const message = JSON.parse(vector.payload_utf8);
      const parsed = probeResultSchema.safeParse(message);
      expect(parsed.success).toBe(true);
      expect(parsed.data).toEqual(message);
      expect(Object.keys(message)).toEqual(['kind', 'version', 'probe_id', 'tenant_id', 'executor_id', 'nonce', 'origin', 'challenge_id', 'answered', 'matched', 'address', 'failure']);
      // It repeats the probe's identifiers.
      expect(message).toMatchObject({ probe_id: probe.probe_id, tenant_id: probe.tenant_id, nonce: probe.nonce, origin: probe.origin, challenge_id: probe.challenge_id });
    }
    expect(JSON.parse(V.probe_result.payload_utf8)).toMatchObject({ answered: true, matched: true, address: '2606:2800:220:1::1', failure: 'none' });
    expect(JSON.parse(V.probe_result_refused.payload_utf8)).toMatchObject({ answered: false, matched: false, address: null, failure: 'address_not_public' });
  });

  test('the crate\'s probe-result request verifies against the executor\'s key, over the protocol path', () => {
    const request = V.requests.probe_result;
    const input = { method: 'POST', path: EXECUTOR_PATH.probeResults, body: utf8(request.body), keyId: request.headers['x-parity-key-id'], signature: request.headers['x-parity-signature'] };
    expect(request.path).toBe(EXECUTOR_PATH.probeResults);
    expect(verifyRequest(input, [executorPublic])).toBe(true);
    expect(verifyRequest({ ...input, path: EXECUTOR_PATH.results }, [executorPublic])).toBe(false);
    expect(verifyRequest({ ...input, body: utf8(`${request.body} `) }, [executorPublic])).toBe(false);
  });

  test('the crate\'s poll names the probe capability', () => {
    expect(JSON.parse(V.requests.poll.body).capabilities).toEqual([PROBE_CAPABILITY]);
  });
});
