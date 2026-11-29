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
} from '../src/server/managed/wire.ts';

const V = JSON.parse(readFileSync(new URL('./fixtures/executor/vectors.json', import.meta.url), 'utf8'));
const dispatchSeed = keyBytes(V.keys.dispatch.seed, 'dispatch');
const dispatchPublic = keyBytes(V.keys.dispatch.public, 'dispatch public');
const executorSeed = keyBytes(V.keys.executor.seed, 'executor');
const executorPublic = keyBytes(V.keys.executor.public, 'executor public');
const sealingSecret = keyBytes(V.keys.sealing.secret, 'sealing');
const sealingPublic = keyBytes(V.keys.sealing.public, 'sealing public');

describe('constants are the crate\'s', () => {
  test('signing contexts and protocol paths', () => {
    // What the crate defines today is pinned against its own vectors, exactly.
    const { probe, probe_result, ...crateContexts } = CONTEXT;
    const { probeResults, ...cratePaths } = EXECUTOR_PATH;
    expect(crateContexts).toEqual(V.contexts);
    expect(cratePaths).toEqual(V.paths);
    // What it does not define yet (the verification probe: infra/executor/ARCHITECTURE.md, "Deferred until
    // acceptance round 1 concludes") is defined here first, and collides with nothing the crate signs.
    expect({ probe, probe_result, probeResults }).toEqual({ probe: 'parity-executor/probe/v1\n', probe_result: 'parity-executor/probe-result/v1\n', probeResults: '/v1/executor/probe-results' });
    expect(new Set(Object.values(CONTEXT)).size).toBe(6);
    for (const context of Object.values(crateContexts)) expect([probe, probe_result]).not.toContain(context);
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
