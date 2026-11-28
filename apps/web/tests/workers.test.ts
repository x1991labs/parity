/**
 * Cloudflare Workers plumbing, exercised with fakes: Hyperdrive selection, the
 * R2 bucket binding, the rate-limit binding, the queue producer and consumer.
 * Nothing here needs workerd; `scripts/cf-smoke.mjs` covers the real runtime.
 */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { PermanentEmailError, RetryableEmailError, type EmailMessage, type EmailProvider } from '@x1991/email';
import { getBlobStore, selectBlobStore } from '../src/server/adapters/blob/index.ts';
import { createR2BindingBlobStore } from '../src/server/adapters/blob/r2-binding.ts';
import { BlobStoreError } from '../src/server/adapters/blob/types.ts';
import { getBindings, getWaitUntil, setBindingsForTests, type ParityBindings, type R2BucketBinding } from '../src/server/adapters/cloudflare/index.ts';
import { selectDatabaseTarget } from '../src/server/adapters/database/index.ts';
import { setEmailProviderForTests } from '../src/server/adapters/email/index.ts';
import { rateLimit, takeToken } from '../src/server/adapters/ratelimit/index.ts';
import { flushBackground } from '../src/server/background.ts';
import { MAX_CHUNK_PLAINTEXT_BYTES } from '../src/server/crypto.ts';
import { query } from '../src/server/db.ts';
import { config } from '../src/server/env.ts';
import { consumeJobs, dispatchOutbox } from '../src/server/jobs.ts';
import {
  DEFAULT_RETRY_DELAY_SECONDS,
  MAX_RETRY_DELAY_SECONDS,
  clampDelay,
  isLoopbackHost,
  retryBatch,
  setInternalTokenForTests,
  settleBatch,
  toIncoming,
  type JobDecision,
  type QueueBatchLike,
} from '../src/server/queue-protocol.ts';
import { call, colleague, ingest, makeReport, resetDb, scenario, shutdown, step, workspace } from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

const count = async (table: string): Promise<number> => (await query<{ n: number }>(`SELECT COUNT(*)::int AS n FROM ${table}`))[0]!.n;

// ---- fakes -------------------------------------------------------------------

function fakeBucket() {
  const objects = new Map<string, Uint8Array>();
  const state = { failPuts: false, failGets: false, deleteCalls: [] as number[] };
  const bucket: R2BucketBinding = {
    async put(key, value) {
      if (state.failPuts) throw new Error(`R2 internal error for bucket parity-artifacts key ${key}`);
      const view = value instanceof ArrayBuffer ? new Uint8Array(value) : new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      objects.set(key, view.slice());
    },
    async get(key) {
      if (state.failGets) throw new Error('R2 internal error');
      const value = objects.get(key);
      return value ? { arrayBuffer: async () => value.slice().buffer as ArrayBuffer } : null;
    },
    async delete(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      state.deleteCalls.push(list.length);
      for (const key of list) objects.delete(key);
    },
  };
  return { bucket, objects, state };
}

function fakeQueue() {
  const sent: { message: unknown; options?: unknown }[] = [];
  const state = { fail: false };
  return {
    sent,
    state,
    queue: {
      async send(message: unknown, options?: unknown) {
        if (state.fail) throw new Error('queue unavailable');
        sent.push({ message: structuredClone(message), options });
      },
    },
  };
}

/** A MessageBatch double that records what the consumer did with each message. */
function fakeBatch(bodies: unknown[], attempts = 1) {
  const outcome = new Map<string, { action: 'ack' | 'retry'; delaySeconds?: number }>();
  const batch: QueueBatchLike = {
    queue: 'parity-jobs',
    messages: bodies.map((body, i) => ({
      id: `msg-${i}`,
      attempts,
      body,
      ack: () => void outcome.set(`msg-${i}`, { action: 'ack' }),
      retry: (options?: { delaySeconds?: number }) => void outcome.set(`msg-${i}`, { action: 'retry', delaySeconds: options?.delaySeconds }),
    })),
  };
  return { batch, outcome };
}

/** Drives a batch the way cloudflare/worker.ts does: forward to the internal route, then settle. */
async function deliver(batch: QueueBatchLike): Promise<void> {
  setInternalTokenForTests('isolate-token-for-tests');
  const res = await call('POST', '/api/internal/queue', { origin: null, body: toIncoming(batch), headers: { authorization: 'Bearer isolate-token-for-tests' } });
  if (res.status !== 200) return retryBatch(batch);
  settleBatch(batch, res.body.decisions as JobDecision[]);
}

function fakeProvider(behave: (message: EmailMessage, n: number) => { id: string } | Error = (_m, n) => ({ id: `msg_${n}` })) {
  const sent: EmailMessage[] = [];
  const provider: EmailProvider = {
    name: 'resend',
    async send(message) {
      sent.push(message);
      const result = behave(message, sent.length);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  setEmailProviderForTests(provider);
  return sent;
}

interface OutboxRow {
  id: string;
  status: string;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
}
const outbox = () => query<OutboxRow>('SELECT id, status, attempts, next_attempt_at, last_error FROM x1991.email_outbox ORDER BY created_at, to_email');

/** A Team workspace with `subscribers` people subscribed to failed runs. */
async function subscribed(subscribers = 1) {
  const ws = await workspace('team');
  const path = `/api/orgs/${ws.org}/projects/${ws.project.id}/notifications`;
  await call('PUT', path, { cookie: ws.admin.cookie });
  for (let i = 1; i < subscribers; i++) await call('PUT', path, { cookie: (await colleague(ws.admin)).cookie });
  return ws;
}

// ---- local preview and runtime limits ------------------------------------------

describe('local Workers preview mode', () => {
  const asProduction = (fn: () => void) => {
    const env = process.env as Record<string, string | undefined>;
    env.NODE_ENV = 'production';
    try {
      fn();
    } finally {
      env.NODE_ENV = 'test';
    }
  };

  test('a production build refuses development identities unless PARITY_LOCAL_PREVIEW=1', () => {
    asProduction(() => {
      process.env.PARITY_AUTH = 'local';
      expect(() => config.authMode).toThrow(/refused in production/);
      expect(config.isStrictProduction).toBe(true);
      expect(config.billingProvider).toBe('none');
      // Only the exact value 1 counts.
      process.env.PARITY_LOCAL_PREVIEW = 'true';
      expect(() => config.authMode).toThrow(/refused in production/);
      process.env.PARITY_LOCAL_PREVIEW = '1';
      expect(config.authMode).toBe('local');
      expect(config.isProduction).toBe(true);
      expect(config.isStrictProduction).toBe(false);
      expect(config.billingProvider).toBe('local');
    });
  });

  test('the development endpoints stay closed in a production build without the preview flag', async () => {
    const env = process.env as Record<string, string | undefined>;
    env.NODE_ENV = 'production';
    env.PARITY_AUTH = 'clerk';
    env.CLERK_SECRET_KEY = 'sk_test_placeholder';
    try {
      expect((await call('POST', '/api/dev/session', { body: { user: 'admin' } })).status).toBe(404);
      expect((await call('GET', '/api/dev/identities')).status).toBe(404);
    } finally {
      env.NODE_ENV = 'test';
    }
  });

  test('stored chunks decompress within what workerd allows (maxOutputLength ≤ 128 MiB)', () => {
    // workerd rejects gunzipSync({ maxOutputLength }) above 128 MiB with a RangeError; Node does not.
    expect(MAX_CHUNK_PLAINTEXT_BYTES).toBeLessThanOrEqual(128 * 1024 * 1024);
    process.env.PARITY_ARTIFACT_CHUNK_BYTES = String(1024 ** 3);
    process.env.PARITY_INGEST_MAX_SCENARIO_BYTES = String(1024 ** 3);
    expect(config.limits.chunkBytes + config.limits.scenarioBytes).toBeLessThanOrEqual(MAX_CHUNK_PLAINTEXT_BYTES);
  });
});

// ---- bindings helper ---------------------------------------------------------

describe('bindings helper', () => {
  test('off Workers there are no bindings and no waitUntil: every caller falls back', () => {
    expect(config.isWorkers).toBe(false);
    expect(getBindings()).toBeNull();
    expect(getWaitUntil()).toBeNull();
  });

  test('the test hook supplies fake bindings and is undone by resetDb', () => {
    const waited: Promise<unknown>[] = [];
    setBindingsForTests({ HYPERDRIVE: { connectionString: 'postgres://x' } }, (p) => void waited.push(p));
    expect(getBindings()?.HYPERDRIVE?.connectionString).toBe('postgres://x');
    getWaitUntil()!(Promise.resolve());
    expect(waited).toHaveLength(1);
    setBindingsForTests(null);
    expect(getBindings()).toBeNull();
  });
});

// ---- Hyperdrive ----------------------------------------------------------------

describe('database target selection (Hyperdrive)', () => {
  const hyperdrive = { connectionString: 'postgresql://user:pw@abc123.hyperdrive.local:5432/db' };
  const url = 'postgresql://postgres.ref:pw@aws-0-eu.pooler.supabase.com:6543/postgres';

  test('on Workers with the binding, Hyperdrive wins over DATABASE_URL', () => {
    expect(selectDatabaseTarget({ isWorkers: true, isProduction: true, hyperdrive, databaseUrl: url })).toEqual({ kind: 'hyperdrive', connectionString: hyperdrive.connectionString });
    expect(selectDatabaseTarget({ isWorkers: true, isProduction: true, hyperdrive, databaseUrl: null }).kind).toBe('hyperdrive');
  });

  test('on Workers without a usable binding it falls back to DATABASE_URL', () => {
    for (const binding of [null, undefined, {}, { connectionString: '' }, { connectionString: '   ' }, { connectionString: 42 }]) {
      expect(selectDatabaseTarget({ isWorkers: true, isProduction: true, hyperdrive: binding, databaseUrl: url })).toEqual({ kind: 'url', connectionString: url });
    }
  });

  test('off Workers the binding is never used, even if something supplies one', () => {
    expect(selectDatabaseTarget({ isWorkers: false, isProduction: true, hyperdrive, databaseUrl: url })).toEqual({ kind: 'url', connectionString: url });
    expect(selectDatabaseTarget({ isWorkers: false, isProduction: false, hyperdrive, databaseUrl: null })).toEqual({ kind: 'pglite' });
  });

  test('the embedded database is never chosen on Workers or in production', () => {
    expect(() => selectDatabaseTarget({ isWorkers: true, isProduction: true, hyperdrive: null, databaseUrl: null })).toThrow(/bind HYPERDRIVE .* or set the DATABASE_URL secret/);
    expect(() => selectDatabaseTarget({ isWorkers: true, isProduction: false, hyperdrive: null, databaseUrl: null })).toThrow(/No database configured/);
    expect(() => selectDatabaseTarget({ isWorkers: false, isProduction: true, hyperdrive: null, databaseUrl: null })).toThrow(/DATABASE_URL is required in production/);
  });
});

// ---- R2 by binding ---------------------------------------------------------------

describe('R2 bucket binding', () => {
  test('selection: BLOB_STORE=r2 prefers the binding and falls back to S3 credentials', () => {
    const none = { hasBinding: false, hasS3Credentials: false, strict: false };
    expect(selectBlobStore({ ...none, choice: 'r2', hasBinding: true, hasS3Credentials: true })).toBe('r2-binding');
    expect(selectBlobStore({ ...none, choice: 'r2', hasS3Credentials: true })).toBe('r2');
    expect(() => selectBlobStore({ ...none, choice: 'r2' })).toThrow(/PARITY_ARTIFACTS bucket binding/);
    // Unset: whatever is configured, binding first; Postgres only outside production.
    expect(selectBlobStore({ ...none, choice: null, hasBinding: true })).toBe('r2-binding');
    expect(selectBlobStore({ ...none, choice: null, hasS3Credentials: true })).toBe('r2');
    expect(selectBlobStore({ ...none, choice: null })).toBe('postgres');
    expect(() => selectBlobStore({ ...none, choice: null, strict: true })).toThrow(/requires an explicit BLOB_STORE=postgres/);
    // Postgres is only ever an explicit choice once R2 is available.
    expect(selectBlobStore({ choice: 'postgres', hasBinding: true, hasS3Credentials: true, strict: true })).toBe('postgres');
  });

  test('the store round-trips bytes, reports a missing object as null and batches deletes', async () => {
    const { bucket, objects, state } = fakeBucket();
    const store = createR2BindingBlobStore(bucket);
    expect(store.name).toBe('r2-binding');
    await store.put('parity/o/p/r/0', new Uint8Array([1, 2, 3]));
    expect(await store.get('parity/o/p/r/0')).toEqual(new Uint8Array([1, 2, 3]));
    expect(await store.get('parity/o/p/r/1')).toBeNull();
    for (let i = 0; i < 2100; i++) objects.set(`k/${i}`, new Uint8Array([0]));
    await store.delete(Array.from({ length: 2100 }, (_, i) => `k/${i}`));
    expect(state.deleteCalls).toEqual([1000, 1000, 100]);
    expect(objects.size).toBe(1);
    await store.delete([]); // nothing to do, no call
    expect(state.deleteCalls).toHaveLength(3);
  });

  test('binding failures surface as BlobStoreError without bucket or key names', async () => {
    const { bucket, state } = fakeBucket();
    const store = createR2BindingBlobStore(bucket);
    state.failPuts = true;
    state.failGets = true;
    await expect(store.put('secret/key', new Uint8Array([1]))).rejects.toThrow(/^Blob store unavailable \(PUT\)$/);
    await expect(store.get('secret/key')).rejects.toBeInstanceOf(BlobStoreError);
  });

  test('with the binding, artifacts go to R2 only: nothing transits PostgreSQL, and reads come back from the bucket', async () => {
    const { admin, token } = await workspace();
    const { bucket, objects } = fakeBucket();
    setBindingsForTests({ PARITY_ARTIFACTS: bucket });
    process.env.BLOB_STORE = 'r2';
    process.env.PARITY_ARTIFACT_CHUNK_BYTES = '2048';
    expect(getBlobStore().name).toBe('r2-binding');
    const scenarios = Array.from({ length: 6 }, (_, i) =>
      scenario(`s${i}`, [step('get', [], { baseline: { response: { status: 200, headers: {}, body: { marker: `PAYLOAD-${i}`, pad: 'x'.repeat(900) }, body_bytes: 1, duration_ms: 1 } } })]),
    );
    const res = await ingest(token.secret, makeReport({ scenarios }));
    expect(res.status).toBe(201);
    expect(await count('parity.blobs')).toBe(0);
    expect(objects.size).toBeGreaterThan(1);
    for (const [key, bytes] of objects) {
      expect(key).toMatch(new RegExp(`^parity/${admin.orgId}/prj_[0-9a-f]+/${res.body.run.id}/\\d+$`));
      expect(Buffer.from(bytes).includes('PAYLOAD-')).toBe(false); // ciphertext only
    }
    const run = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie });
    const detail = await call('GET', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}/scenarios/${run.body.scenarios[4].id}`, { cookie: admin.cookie });
    expect(detail.body.result.steps[0].baseline.response.body.marker).toBe('PAYLOAD-4');
    // Deleting the run empties the bucket; still nothing in Postgres.
    expect((await call('DELETE', `/api/orgs/${admin.orgId}/runs/${res.body.run.id}`, { cookie: admin.cookie })).status).toBe(200);
    await flushBackground();
    expect(objects.size).toBe(0);
    expect(await count('parity.blobs')).toBe(0);
  });

  test('an R2 failure fails the upload (503); it never falls back to PostgreSQL', async () => {
    const { token } = await workspace();
    const { bucket, state } = fakeBucket();
    setBindingsForTests({ PARITY_ARTIFACTS: bucket });
    state.failPuts = true;
    const res = await ingest(token.secret, makeReport());
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('storage_unavailable');
    expect(await count('parity.blobs')).toBe(0);
    expect(await count('parity.runs')).toBe(0);
  });

  test('in production, PostgreSQL is never the silent default for artifacts', () => {
    const env = process.env as Record<string, string | undefined>;
    env.NODE_ENV = 'production';
    try {
      expect(() => getBlobStore()).toThrow(/No artifact store configured/);
      process.env.BLOB_STORE = 'postgres';
      expect(getBlobStore().name).toBe('postgres');
    } finally {
      env.NODE_ENV = 'test';
    }
  });
});

// ---- rate limiting ---------------------------------------------------------------

describe('rate limiting', () => {
  function fakeLimiter(allow: (key: string, n: number) => boolean) {
    const keys: string[] = [];
    return { keys, binding: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: allow(key, keys.length) }) } };
  }

  test('without a binding the in-memory limiter decides', async () => {
    const request = { limiter: 'ingest' as const, key: 'token:a', capacity: 2, perMs: 60_000 };
    expect([(await rateLimit(request, 0)).allowed, (await rateLimit(request, 0)).allowed, (await rateLimit(request, 0)).allowed]).toEqual([true, true, false]);
    expect((await rateLimit(request, 0)).retryAfter).toBeGreaterThan(0);
    // Limiters are namespaced: the same key under another limiter has its own budget.
    expect((await rateLimit({ ...request, limiter: 'auth' }, 0)).allowed).toBe(true);
    expect(takeToken('direct', 1, 1000, 0).allowed).toBe(true);
  });

  test('with a binding, the binding decides and the in-memory budget is not consumed', async () => {
    const limiter = fakeLimiter((_key, n) => n <= 3);
    setBindingsForTests({ INGEST_RATE_LIMITER: limiter.binding });
    const request = { limiter: 'ingest' as const, key: 'token:b', capacity: 1, perMs: 60_000 };
    const decisions = [];
    for (let i = 0; i < 4; i++) decisions.push(await rateLimit(request));
    expect(decisions.map((d) => d.allowed)).toEqual([true, true, true, false]);
    expect(decisions[3]!.retryAfter).toBe(60);
    expect(limiter.keys).toEqual(['token:b', 'token:b', 'token:b', 'token:b']);
    // The other limiter has no binding here, so it stays in memory.
    expect((await rateLimit({ ...request, limiter: 'auth' })).allowed).toBe(true);
    expect(limiter.keys).toHaveLength(4);
  });

  test('capacity 0 means unlimited for both implementations; a failing binding falls back to memory', async () => {
    const limiter = fakeLimiter(() => false);
    setBindingsForTests({ INGEST_RATE_LIMITER: limiter.binding });
    expect((await rateLimit({ limiter: 'ingest', key: 'k', capacity: 0, perMs: 60_000 })).allowed).toBe(true);
    expect(limiter.keys).toHaveLength(0);
    setBindingsForTests({ INGEST_RATE_LIMITER: { limit: async () => Promise.reject(new Error('binding down')) } });
    expect((await rateLimit({ limiter: 'ingest', key: 'k', capacity: 1, perMs: 60_000 })).allowed).toBe(true);
    expect((await rateLimit({ limiter: 'ingest', key: 'k', capacity: 1, perMs: 60_000 })).allowed).toBe(false);
  });

  test('ingest asks the bindings: per token for valid tokens, per address for bad ones', async () => {
    const { token } = await workspace();
    const ingestLimiter = fakeLimiter((_key, n) => n <= 1);
    const authLimiter = fakeLimiter(() => false);
    setBindingsForTests({ INGEST_RATE_LIMITER: ingestLimiter.binding, AUTH_RATE_LIMITER: authLimiter.binding } satisfies ParityBindings);
    expect((await ingest(token.secret, makeReport())).status).toBe(201);
    const limited = await ingest(token.secret, makeReport());
    expect(limited.status).toBe(429);
    expect(limited.body.error).toMatchObject({ code: 'rate_limited', retry_after: 60 });
    expect(limited.headers.get('retry-after')).toBe('60');
    expect(ingestLimiter.keys.every((key) => /^token:tok_/.test(key))).toBe(true);
    const guess = await ingest('pty_wrong', makeReport(), { headers: { 'x-forwarded-for': '203.0.113.9' } });
    expect(guess.status).toBe(429);
    expect(authLimiter.keys).toEqual(['ingest:203.0.113.9']);
  });
});

// ---- queue producer ----------------------------------------------------------------

describe('queue producer', () => {
  test('with the queue bound, a failed run sends ids only and nothing is sent in the request', async () => {
    const ws = await subscribed(2);
    const sent = fakeProvider();
    const { queue, sent: messages } = fakeQueue();
    setBindingsForTests({ PARITY_JOBS: queue });
    const res = await ingest(ws.token.secret, makeReport());
    expect(res.status).toBe(201);
    await flushBackground();
    const rows = await outbox();
    expect(rows).toHaveLength(2);
    expect(messages).toHaveLength(1);
    expect(messages[0]!.message).toEqual({ type: 'outbox', ids: expect.arrayContaining(rows.map((r) => r.id)) });
    expect(Object.keys(messages[0]!.message as object).sort()).toEqual(['ids', 'type']);
    // No payload, no address, no report content in the message.
    expect(JSON.stringify(messages[0]!.message)).not.toMatch(/@|run_|prj_|org_/);
    // Delivery is the consumer's job now.
    expect(sent).toHaveLength(0);
    expect(rows.every((r) => r.status === 'queued' && r.attempts === 0)).toBe(true);
  });

  test('a passing run sends no message; large batches are split', async () => {
    const { queue, sent: messages } = fakeQueue();
    setBindingsForTests({ PARITY_JOBS: queue });
    expect(await dispatchOutbox([])).toBe('none');
    const ids = Array.from({ length: 60 }, (_, i) => `eml_${i.toString(16).padStart(20, '0')}`);
    expect(await dispatchOutbox(ids)).toBe('queue');
    expect(messages.map((m) => (m.message as { ids: string[] }).ids.length)).toEqual([25, 25, 10]);
  });

  test('without the binding (or when the queue refuses) delivery stays in the background, as before', async () => {
    const ws = await subscribed();
    const sent = fakeProvider();
    expect((await ingest(ws.token.secret, makeReport())).status).toBe(201);
    await flushBackground();
    expect(sent).toHaveLength(1);

    const { queue, state } = fakeQueue();
    state.fail = true;
    setBindingsForTests({ PARITY_JOBS: queue });
    expect((await ingest(ws.token.secret, makeReport())).status).toBe(201);
    await flushBackground();
    expect(sent).toHaveLength(2);
    expect((await outbox()).every((r) => r.status === 'sent')).toBe(true);
  });
});

// ---- queue consumer ----------------------------------------------------------------

describe('queue consumer', () => {
  /** A failed run whose email is waiting in the outbox, and the message a producer would have sent. */
  async function queued(subscribers = 1) {
    const ws = await subscribed(subscribers);
    const { queue, sent: messages } = fakeQueue();
    setBindingsForTests({ PARITY_JOBS: queue });
    expect((await ingest(ws.token.secret, makeReport())).status).toBe(201);
    setBindingsForTests(undefined);
    return { ...ws, message: messages[0]!.message as { type: 'outbox'; ids: string[] } };
  }

  test('success → the email is sent once and the message is acknowledged', async () => {
    const t = await queued();
    const sent = fakeProvider();
    const { batch, outcome } = fakeBatch([t.message]);
    await deliver(batch);
    expect(outcome.get('msg-0')).toEqual({ action: 'ack' });
    expect(sent).toHaveLength(1);
    expect((await outbox())[0]).toMatchObject({ status: 'sent', attempts: 1, last_error: null });
  });

  test('retryable failure → the message is retried when the row is due, with the same idempotency key', async () => {
    const t = await queued();
    const sent = fakeProvider((_m, n) => (n === 1 ? new RetryableEmailError('rate limited', { retryAfterSeconds: 120 }) : { id: 'msg_ok' }));
    const first = fakeBatch([t.message]);
    await deliver(first.batch);
    const retry = first.outcome.get('msg-0')!;
    expect(retry.action).toBe('retry');
    expect(retry.delaySeconds).toBeGreaterThanOrEqual(120);
    expect(retry.delaySeconds).toBeLessThanOrEqual(MAX_RETRY_DELAY_SECONDS);
    const [row] = await outbox();
    expect(row).toMatchObject({ status: 'queued', attempts: 1 });
    // Redelivered too early: not due, nothing is sent, nothing to retry.
    const early = fakeBatch([t.message], 2);
    await deliver(early.batch);
    expect(early.outcome.get('msg-0')).toEqual({ action: 'ack' });
    expect(sent).toHaveLength(1);
    // Redelivered when due: sent, with the same key.
    const decisions = await consumeJobs([{ id: 'm', attempts: 2, body: t.message }], row!.next_attempt_at + 1);
    expect(decisions).toEqual([{ id: 'm', action: 'ack' }]);
    expect(sent.map((m) => m.idempotencyKey)).toEqual([sent[0]!.idempotencyKey, sent[0]!.idempotencyKey]);
    expect((await outbox())[0]).toMatchObject({ status: 'sent', attempts: 2 });
  });

  test('permanent failure → acknowledged, and the row is marked failed', async () => {
    const t = await queued();
    const sent = fakeProvider(() => new PermanentEmailError('invalid recipient', { status: 422 }));
    const { batch, outcome } = fakeBatch([t.message]);
    await deliver(batch);
    expect(outcome.get('msg-0')).toEqual({ action: 'ack' });
    expect(sent).toHaveLength(1);
    const [row] = await outbox();
    expect(row).toMatchObject({ status: 'failed', attempts: 1 });
    expect(row!.last_error).toContain('PermanentEmailError');
    // A redelivery does not try again.
    await deliver(fakeBatch([t.message], 2).batch);
    expect(sent).toHaveLength(1);
  });

  test('duplicate delivery → no second send, even within one batch and across batches', async () => {
    const t = await queued(2);
    const sent = fakeProvider();
    const { batch, outcome } = fakeBatch([t.message, t.message, t.message]);
    await deliver(batch);
    expect([...outcome.values()]).toEqual([{ action: 'ack' }, { action: 'ack' }, { action: 'ack' }]);
    expect(sent).toHaveLength(2);
    await deliver(fakeBatch([t.message], 2).batch);
    expect(sent).toHaveLength(2);
    expect(new Set(sent.map((m) => m.idempotencyKey)).size).toBe(2);
    // The cron sweep finds nothing left either.
    process.env.CRON_SECRET = 'cron-secret-value';
    const cron = await call('POST', '/api/internal/cron', { origin: null, headers: { authorization: 'Bearer cron-secret-value' } });
    expect(cron.body.outbox).toMatchObject({ claimed: 0, sent: 0 });
  });

  test('a message this code does not understand is acknowledged and dropped, never retried', async () => {
    const sent = fakeProvider();
    const bodies = [null, 'outbox', { type: 'other', ids: ['eml_00'] }, { type: 'outbox', ids: [] }, { type: 'outbox', ids: ["eml_00'; DROP TABLE x"] }, { type: 'outbox', ids: [42] }];
    const { batch, outcome } = fakeBatch(bodies);
    await deliver(batch);
    expect([...outcome.values()].every((o) => o.action === 'ack')).toBe(true);
    expect(sent).toHaveLength(0);
  });

  test('a message for rows that no longer exist is acknowledged', async () => {
    fakeProvider();
    expect(await consumeJobs([{ id: 'm', attempts: 1, body: { type: 'outbox', ids: ['eml_0123456789abcdef0123'] } }])).toEqual([{ id: 'm', action: 'ack' }]);
  });

  test('when the application cannot take the batch, every message is retried with backoff', async () => {
    const { batch, outcome } = fakeBatch([{ type: 'outbox', ids: ['eml_00'] }, { type: 'outbox', ids: ['eml_01'] }], 3);
    retryBatch(batch);
    expect([...outcome.values()]).toEqual([
      { action: 'retry', delaySeconds: DEFAULT_RETRY_DELAY_SECONDS * 3 },
      { action: 'retry', delaySeconds: DEFAULT_RETRY_DELAY_SECONDS * 3 },
    ]);
    // A message the application did not decide is retried, not lost.
    const partial = fakeBatch([{ a: 1 }, { b: 2 }]);
    expect(settleBatch(partial.batch, [{ id: 'msg-0', action: 'ack' }])).toEqual({ acked: 1, retried: 1 });
    expect(partial.outcome.get('msg-1')).toEqual({ action: 'retry', delaySeconds: DEFAULT_RETRY_DELAY_SECONDS });
    expect([clampDelay(0), clampDelay(1.2), clampDelay(1e9), clampDelay(Number.NaN)]).toEqual([1, 2, MAX_RETRY_DELAY_SECONDS, DEFAULT_RETRY_DELAY_SECONDS]);
  });

  test('the internal queue endpoint accepts the isolate token or CRON_SECRET and nothing else', async () => {
    const post = (authorization?: string) =>
      call('POST', '/api/internal/queue', { origin: null, body: { queue: 'parity-jobs', messages: [] }, headers: authorization ? { authorization } : {} });
    // Neither configured: the endpoint does not exist as far as callers are concerned.
    expect((await post('Bearer anything')).status).toBe(503);
    setInternalTokenForTests('isolate-token');
    expect((await post()).status).toBe(401);
    expect((await post('Bearer wrong')).status).toBe(401);
    expect((await post('Bearer isolate-token')).body).toEqual({ decisions: [] });
    process.env.CRON_SECRET = 'cron-secret-value';
    expect((await post('Bearer cron-secret-value')).status).toBe(200);
    expect((await post('Bearer isolate-token')).status).toBe(200);
    // The same rule guards the cron endpoint.
    expect((await call('POST', '/api/internal/cron', { origin: null, headers: { authorization: 'Bearer isolate-token' } })).status).toBe(200);
    expect((await call('POST', '/api/internal/cron', { origin: null, headers: { authorization: 'Bearer nope' } })).status).toBe(401);
  });

  test('loopback detection for the local preview guard', () => {
    expect(['localhost', '127.0.0.1', '[::1]', 'app.localhost'].map(isLoopbackHost)).toEqual([true, true, true, true]);
    expect(['parity.x1991labs.com', 'localhost.evil.example', '127.0.0.1.nip.io', '10.0.0.1'].map(isLoopbackHost)).toEqual([false, false, false, false]);
  });
});
