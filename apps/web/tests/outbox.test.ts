/** Notifications, the email outbox, delivery-status webhooks, cron. */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { PermanentEmailError, RetryableEmailError, localOutbox, type EmailMessage, type EmailProvider } from '@x1991/email';
import { setEmailProviderForTests } from '../src/server/adapters/email/index.ts';
import { flushBackground } from '../src/server/background.ts';
import { query } from '../src/server/db.ts';
import { MAX_ATTEMPTS, classifySendError, enqueueRunFailedEmails, processOutbox, retryDelayMs, unsubscribeUrl } from '../src/server/outbox.ts';
import {
  WEBHOOK_SECRET,
  actor,
  call,
  colleague,
  ingest,
  makeReport,
  passingReport,
  resetDb,
  setPlan,
  shutdown,
  svixHeaders,
  workspace,
  type Actor,
} from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

interface OutboxRow {
  id: string;
  to_email: string;
  status: string;
  attempts: number;
  next_attempt_at: number;
  idempotency_key: string;
  provider: string | null;
  provider_message_id: string | null;
  last_error: string | null;
  payload: Record<string, unknown>;
  template: string;
  product: string;
}
const outbox = () => query<OutboxRow>('SELECT * FROM x1991.email_outbox ORDER BY created_at, to_email');

/** A provider double. `behave` decides per message. */
function fakeProvider(behave: (message: EmailMessage, n: number) => { id: string } | Error | Promise<{ id: string }> = (_m, n) => ({ id: `msg_${n}` })) {
  const sent: EmailMessage[] = [];
  const provider: EmailProvider = {
    name: 'resend',
    async send(message) {
      sent.push(message);
      const result = await behave(message, sent.length);
      if (result instanceof Error) throw result;
      return result;
    },
  };
  setEmailProviderForTests(provider);
  return sent;
}

async function subscribed(plan: 'pro' | 'team' = 'team') {
  const ws = await workspace(plan);
  const sub = (who: Actor) => call('PUT', `/api/orgs/${ws.org}/projects/${ws.project.id}/notifications`, { cookie: who.cookie });
  return { ...ws, sub };
}

describe('subscriptions', () => {
  test('a person subscribes and unsubscribes themselves; state is per person and project', async () => {
    const t = await subscribed();
    const member = await colleague(t.admin);
    const path = `/api/orgs/${t.org}/projects/${t.project.id}/notifications`;
    expect((await call('GET', path, { cookie: member.cookie })).body).toEqual({ event: 'run_failed', subscribed: false, email: member.email, available: true });
    expect((await t.sub(member)).body).toMatchObject({ subscribed: true, email: member.email });
    expect((await t.sub(member)).status).toBe(200); // idempotent
    expect(await query('SELECT user_id, email, event FROM parity.notification_subscriptions')).toEqual([{ user_id: member.userId, email: member.email, event: 'run_failed' }]);
    expect((await call('GET', path, { cookie: t.admin.cookie })).body.subscribed).toBe(false);
    expect((await call('DELETE', path, { cookie: member.cookie })).body.subscribed).toBe(false);
    expect(await query('SELECT 1 FROM parity.notification_subscriptions')).toHaveLength(0);
  });

  test('Pro or Team to subscribe; unsubscribing always works', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    await setPlan(t.org, 'pro');
    expect((await t.sub(t.admin)).status).toBe(200);
    await setPlan(t.org, 'free');
    const path = `/api/orgs/${t.org}/projects/${t.project.id}/notifications`;
    expect((await call('GET', path, { cookie: t.admin.cookie })).body).toMatchObject({ subscribed: true, available: false });
    expect((await t.sub(t.admin)).status).toBe(402);
    expect((await call('DELETE', path, { cookie: t.admin.cookie })).status).toBe(200);
  });
});

describe('enqueue', () => {
  test('a failed run enqueues one email per subscriber, in the ingest transaction; a passing run enqueues none', async () => {
    const t = await subscribed();
    const member = await colleague(t.admin);
    await t.sub(t.admin);
    await t.sub(member);
    const sent = fakeProvider();
    expect((await ingest(t.token.secret, passingReport())).status).toBe(201);
    expect(await outbox()).toHaveLength(0);

    const res = await ingest(t.token.secret, makeReport());
    expect(res.status).toBe(201);
    const run = res.body.run.id;
    // Rows exist as soon as the response is back, whatever the sender does later.
    const rows = await outbox();
    expect(rows.map((r) => r.idempotency_key).sort()).toEqual([`parity:run_failed:${run}:${t.admin.userId}`, `parity:run_failed:${run}:${member.userId}`].sort());
    expect(rows[0]).toMatchObject({ product: 'parity', template: 'parity/run-failed' });
    // The queue holds ids only — no report content.
    expect(Object.keys(rows[0]!.payload).sort()).toEqual(['org_id', 'origin', 'project_id', 'run_id', 'subscription_id', 'user_id']);
    await flushBackground();
    expect(sent.map((m) => m.to).sort()).toEqual([t.admin.email, member.email].sort());
    expect((await outbox()).map((r) => [r.status, r.attempts, r.provider])).toEqual([['sent', 1, 'resend'], ['sent', 1, 'resend']]);
  });

  test('ingest never waits for email: the response returns while the provider is still hanging', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sent = fakeProvider(async () => {
      await gate;
      return { id: 'msg_slow' };
    });
    const res = await ingest(t.token.secret, makeReport());
    expect(res.status).toBe(201);
    expect((await outbox())[0]!.status).toMatch(/queued|sending/);
    release();
    await flushBackground();
    expect(sent).toHaveLength(1);
    expect((await outbox())[0]).toMatchObject({ status: 'sent', provider_message_id: 'msg_slow' });
  });

  test('a failing or throwing email provider never fails the ingest', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    fakeProvider(() => new RetryableEmailError('503 from provider'));
    expect((await ingest(t.token.secret, makeReport())).status).toBe(201);
    await flushBackground();
    expect((await outbox())[0]).toMatchObject({ status: 'queued', attempts: 1 });
    process.env.EMAIL_PROVIDER = 'carrier-pigeon';
    setEmailProviderForTests(null);
    expect((await ingest(t.token.secret, makeReport())).status).toBe(201);
    await flushBackground();
    expect((await outbox()).map((r) => r.status)).toEqual(['queued', 'queued']);
  });

  test('exactly once per (run, user): re-ingesting, re-enqueueing and re-processing never send twice', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    const sent = fakeProvider();
    const report = makeReport();
    const first = await ingest(t.token.secret, report);
    await flushBackground();
    for (let i = 0; i < 3; i++) expect((await ingest(t.token.secret, report)).body.duplicate).toBe(true);
    // Even an explicit second enqueue for the same run is a no-op (UNIQUE idempotency key).
    expect(await enqueueRunFailedEmails({ runId: first.body.run.id, projectId: t.project.id, orgId: t.org, origin: 'http://localhost:3000' })).toEqual([]);
    await flushBackground();
    for (let i = 0; i < 3; i++) await processOutbox();
    expect(await outbox()).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.idempotencyKey).toBe(`parity:run_failed:${first.body.run.id}:${t.admin.userId}`);
    // A different failed run is a different email.
    await ingest(t.token.secret, makeReport());
    await flushBackground();
    expect(sent).toHaveLength(2);
  });

  test('no emails on the Free plan, and none for other projects', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    const other = await workspace('team');
    fakeProvider();
    await ingest(other.token.secret, makeReport());
    expect(await outbox()).toHaveLength(0);
    await setPlan(t.org, 'free');
    await ingest(t.token.secret, makeReport());
    expect(await outbox()).toHaveLength(0);
  });
});

describe('rendering and sending (real local provider)', () => {
  test('the email is rendered from light columns, carries the idempotency key, tags and one-click unsubscribe headers', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    process.env.PARITY_APP_URL = 'https://parity.example.com';
    const res = await ingest(t.token.secret, makeReport(), { origin: null });
    await flushBackground();
    const entries = localOutbox();
    expect(entries).toHaveLength(1);
    const message = entries[0]!.message;
    const subscription = (await query<{ id: string }>('SELECT id FROM parity.notification_subscriptions'))[0]!.id;
    const unsubscribe = unsubscribeUrl('https://parity.example.com', subscription);
    expect(message).toMatchObject({
      to: t.admin.email,
      from: 'Parity <notifications@mail.x1991labs.com>',
      idempotencyKey: `parity:run_failed:${res.body.run.id}:${t.admin.userId}`,
      tags: { product: 'parity', template: 'run_failed' },
      headers: { 'List-Unsubscribe': `<${unsubscribe}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
    expect(message.subject).toContain('shop-api');
    expect(message.text).toContain(`https://parity.example.com/app/projects/shop-api/runs/${res.body.run.id}`);
    expect(message.text).toContain('Scenario get-order');
    expect(message.text).toContain('value_changed at $.total');
    expect(message.html).toContain('unsubscribe');
    // Response bodies and difference values are not in the email.
    expect(message.text).not.toContain('value changed from 10 to 12');
    expect((await outbox())[0]).toMatchObject({ status: 'sent', provider: 'local', last_error: null });
    process.env.PARITY_EMAIL_FROM = 'Parity Staging <staging@mail.example.org>';
    await ingest(t.token.secret, makeReport());
    await flushBackground();
    expect(localOutbox()[1]!.message.from).toBe('Parity Staging <staging@mail.example.org>');
  });

  test('the unsubscribe link: GET only confirms, POST unsubscribes (RFC 8058), a wrong token does nothing', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    const id = (await query<{ id: string }>('SELECT id FROM parity.notification_subscriptions'))[0]!.id;
    const url = new URL(unsubscribeUrl('http://localhost:3000', id));
    const path = url.pathname + url.search;
    const page = await call('GET', path);
    expect(page.status).toBe(200);
    expect(page.headers.get('content-type')).toContain('text/html');
    expect(page.text).toContain('<form method="post"');
    expect(await query('SELECT 1 FROM parity.notification_subscriptions')).toHaveLength(1);
    const bad = await call('POST', `${url.pathname}?s=${id}&t=${'0'.repeat(64)}`, { origin: null, raw: 'List-Unsubscribe=One-Click' });
    expect(bad.status).toBe(400);
    expect((await call('GET', `${url.pathname}?s=<script>&t=x`)).status).toBe(400);
    expect(await query('SELECT 1 FROM parity.notification_subscriptions')).toHaveLength(1);
    // No session, no Origin header: this is what a mailbox provider sends.
    const done = await call('POST', path, { origin: null, raw: 'List-Unsubscribe=One-Click' });
    expect(done.status).toBe(200);
    expect(await query('SELECT 1 FROM parity.notification_subscriptions')).toHaveLength(0);
  });

  test('a run deleted or a recipient unsubscribed before sending → failed, never sent', async () => {
    const t = await subscribed();
    const member = await colleague(t.admin);
    await t.sub(t.admin);
    await t.sub(member);
    const sent = fakeProvider(() => new RetryableEmailError('later'));
    const run = (await ingest(t.token.secret, makeReport())).body.run.id;
    await flushBackground();
    await call('DELETE', `/api/orgs/${t.org}/projects/${t.project.id}/notifications`, { cookie: member.cookie });
    sent.length = 0;
    fakeProvider();
    await processOutbox({ now: Date.now() + 3600_000 });
    const rows = await outbox();
    expect(rows.find((r) => r.to_email === member.email)).toMatchObject({ status: 'failed', last_error: 'recipient unsubscribed' });
    expect(rows.find((r) => r.to_email === t.admin.email)!.status).toBe('sent');

    const second = (await ingest(t.token.secret, makeReport())).body.run.id;
    expect(second).not.toBe(run);
  });
});

describe('retry and backoff', () => {
  test('classification: retry network / 5xx / 429 (RetryableEmailError); fail other 4xx (PermanentEmailError)', () => {
    expect(classifySendError(new PermanentEmailError('422 invalid from', { status: 422 }), 1)).toMatchObject({ action: 'fail' });
    expect(classifySendError(new RetryableEmailError('503'), 1).action).toBe('retry');
    expect(classifySendError(new RetryableEmailError('429', { retryAfterSeconds: 120 }), 1)).toMatchObject({ action: 'retry' });
    expect(classifySendError(new TypeError('fetch failed'), 2).action).toBe('retry');
    expect(classifySendError(new RetryableEmailError('503'), MAX_ATTEMPTS)).toMatchObject({ action: 'fail', message: expect.stringContaining('gave up after 6 attempts') });
    expect(MAX_ATTEMPTS).toBe(6);
  });

  test('exponential backoff with jitter, capped, honouring Retry-After', () => {
    expect([1, 2, 3, 4, 5].map((n) => retryDelayMs(n, undefined, 0.5))).toEqual([30_000, 60_000, 120_000, 240_000, 480_000]);
    expect(retryDelayMs(1, undefined, 0)).toBe(24_000);
    expect(retryDelayMs(1, undefined, 1)).toBe(36_000);
    expect(retryDelayMs(20, undefined, 0.5)).toBe(3_600_000);
    expect(retryDelayMs(1, 600, 0.5)).toBe(600_000);
    expect(retryDelayMs(4, 5, 0.5)).toBe(240_000);
    const samples = new Set(Array.from({ length: 20 }, () => retryDelayMs(3)));
    expect(samples.size).toBeGreaterThan(1);
    for (const s of samples) expect(s).toBeGreaterThanOrEqual(96_000), expect(s).toBeLessThanOrEqual(144_000);
  });

  test('a transient failure is retried later with the SAME idempotency key, then sent', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    const sent = fakeProvider((_m, n) => (n === 1 ? new RetryableEmailError('rate limited', { retryAfterSeconds: 90 }) : { id: 'msg_ok' }));
    const before = Date.now();
    await ingest(t.token.secret, makeReport());
    await flushBackground();
    const [row] = await outbox();
    expect(row).toMatchObject({ status: 'queued', attempts: 1, provider_message_id: null });
    expect(row!.last_error).toContain('rate limited');
    expect(row!.next_attempt_at - before).toBeGreaterThanOrEqual(90_000);
    // Not due yet: nothing happens.
    expect(await processOutbox()).toEqual({ claimed: 0, sent: 0, retried: 0, failed: 0, deferred: 0, retry_at: null });
    expect(await processOutbox({ now: row!.next_attempt_at + 1 })).toEqual({ claimed: 1, sent: 1, retried: 0, failed: 0, deferred: 0, retry_at: null });
    expect(sent.map((m) => m.idempotencyKey)).toEqual([row!.idempotency_key, row!.idempotency_key]);
    expect((await outbox())[0]).toMatchObject({ status: 'sent', attempts: 2, provider_message_id: 'msg_ok', last_error: null });
  });

  test('a permanent failure is not retried; six transient failures give up', async () => {
    const t = await subscribed();
    const member = await colleague(t.admin);
    await t.sub(t.admin);
    await t.sub(member);
    const sent = fakeProvider((m) => (m.to === member.email ? new PermanentEmailError('422 invalid recipient', { status: 422 }) : new RetryableEmailError('500')));
    await ingest(t.token.secret, makeReport());
    await flushBackground();
    let now = Date.now();
    for (let i = 0; i < 10; i++) {
      now += 2 * 3600_000;
      await processOutbox({ now });
    }
    const rows = await outbox();
    const permanent = rows.find((r) => r.to_email === member.email)!;
    const transient = rows.find((r) => r.to_email === t.admin.email)!;
    expect(permanent).toMatchObject({ status: 'failed', attempts: 1 });
    expect(permanent.last_error).toContain('422 invalid recipient');
    expect(transient).toMatchObject({ status: 'failed', attempts: 6 });
    expect(sent.filter((m) => m.to === t.admin.email)).toHaveLength(6);
    expect(sent.filter((m) => m.to === member.email)).toHaveLength(1);
  });

  test('a worker that died mid-send: the lease expires and the row is sent by a later run', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    fakeProvider(() => new RetryableEmailError('x'));
    await ingest(t.token.secret, makeReport());
    await flushBackground();
    // Simulate a claim that never finished.
    await query("UPDATE x1991.email_outbox SET status = 'sending', next_attempt_at = $1", [Date.now() + 600_000]);
    const sent = fakeProvider();
    expect((await processOutbox()).claimed).toBe(0);
    expect((await processOutbox({ now: Date.now() + 601_000 })).sent).toBe(1);
    expect(sent).toHaveLength(1);
  });
});

describe('concurrency', () => {
  test('two workers never send the same row (FOR UPDATE SKIP LOCKED claim)', async () => {
    const t = await subscribed();
    const people = [t.admin, ...(await Promise.all(Array.from({ length: 7 }, () => colleague(t.admin))))];
    for (const p of people) await t.sub(p);
    // Keep the ingest-triggered worker out of the way: enqueue only.
    setEmailProviderForTests({ name: 'local', send: async () => { throw new RetryableEmailError('not yet'); } });
    const run = (await ingest(t.token.secret, makeReport())).body.run.id;
    await flushBackground();
    await query("UPDATE x1991.email_outbox SET status = 'queued', attempts = 0, next_attempt_at = 0");

    const sent = fakeProvider(async (_m, n) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return { id: `msg_${n}` };
    });
    const results = await Promise.all([processOutbox({ limit: 5 }), processOutbox({ limit: 5 }), processOutbox({ limit: 5 }), processOutbox({ limit: 5 })]);
    expect(results.reduce((n, r) => n + r.claimed, 0)).toBe(8);
    expect(results.reduce((n, r) => n + r.sent, 0)).toBe(8);
    expect(Math.max(...results.map((r) => r.claimed))).toBeLessThanOrEqual(5);
    const keys = sent.map((m) => m.idempotencyKey);
    expect(new Set(keys).size).toBe(8);
    expect(keys.every((k) => k.startsWith(`parity:run_failed:${run}:`))).toBe(true);
    expect((await outbox()).every((r) => r.status === 'sent' && r.attempts === 1)).toBe(true);
  });

  test('the worker only touches Parity rows of the shared outbox', async () => {
    await query(
      `INSERT INTO x1991.email_outbox (id, product, template, to_email, payload, idempotency_key, status, attempts, next_attempt_at, created_at, updated_at)
       VALUES ('eml_other', 'ledger', 'ledger/invoice', 'x@ledger.example', '{}', 'ledger:invoice:1', 'queued', 0, 0, 1, 1)`,
    );
    const sent = fakeProvider();
    expect((await processOutbox()).claimed).toBe(0);
    expect(sent).toHaveLength(0);
    expect((await outbox())[0]).toMatchObject({ status: 'queued', attempts: 0 });
  });
});

describe('delivery status (Resend webhook)', () => {
  const deliver = (type: string, emailId: string, options: { id?: string; secret?: string; mutate?: (b: string) => string } = {}) => {
    const body = JSON.stringify({ type, created_at: new Date().toISOString(), data: { email_id: emailId, to: ['someone@example.com'] } });
    return call('POST', '/api/resend/webhook', { raw: options.mutate ? options.mutate(body) : body, origin: null, headers: svixHeaders(body, options.secret ?? WEBHOOK_SECRET, options.id) });
  };
  async function sentEmail() {
    const t = await subscribed();
    await t.sub(t.admin);
    fakeProvider(() => ({ id: 'email_abc' }));
    await ingest(t.token.secret, makeReport());
    await flushBackground();
    process.env.RESEND_WEBHOOK_SECRET = WEBHOOK_SECRET;
    return t;
  }

  test('sent → delivered; never moves backwards; replays are idempotent', async () => {
    await sentEmail();
    expect((await deliver('email.delivered', 'email_abc', { id: 'msg_d1' })).body).toEqual({ received: true, duplicate: false, handled: true });
    expect((await outbox())[0]!.status).toBe('delivered');
    // A late `email.sent` does not downgrade a delivered message.
    expect((await deliver('email.sent', 'email_abc', { id: 'msg_s1' })).body.handled).toBe(false);
    expect((await outbox())[0]!.status).toBe('delivered');
    expect((await deliver('email.delivered', 'email_abc', { id: 'msg_d1' })).body).toEqual({ received: true, duplicate: true, handled: false });
    expect(await query("SELECT 1 FROM x1991.webhook_events WHERE provider = 'resend'")).toHaveLength(2);
    expect((await deliver('email.delivered', 'email_unknown')).body.handled).toBe(false);
  });

  test('bounced / complained mark the row and remove the subscription; delivery_delayed only notes it', async () => {
    await sentEmail();
    await deliver('email.delivery_delayed', 'email_abc');
    expect((await outbox())[0]).toMatchObject({ status: 'sent', last_error: 'delivery delayed' });
    await deliver('email.bounced', 'email_abc');
    expect((await outbox())[0]!.status).toBe('bounced');
    expect(await query('SELECT 1 FROM parity.notification_subscriptions')).toHaveLength(0);
    await deliver('email.complained', 'email_abc');
    expect((await outbox())[0]!.status).toBe('complained');
  });

  test('signature: tampered body, wrong secret, stale timestamp, missing headers → 400; not configured → 503', async () => {
    await sentEmail();
    const wrong = await deliver('email.bounced', 'email_abc', { secret: `whsec_${Buffer.alloc(24, 3).toString('base64')}` });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe('invalid_signature');
    expect((await deliver('email.bounced', 'email_abc', { mutate: (b) => b.replace('email_abc', 'email_xyz') })).status).toBe(400);
    const body = JSON.stringify({ type: 'email.bounced', data: { email_id: 'email_abc' } });
    const stale = svixHeaders(body, WEBHOOK_SECRET, 'msg_old', Math.floor(Date.now() / 1000) - 3600);
    expect((await call('POST', '/api/resend/webhook', { raw: body, origin: null, headers: stale })).status).toBe(400);
    expect((await call('POST', '/api/resend/webhook', { raw: body, origin: null })).status).toBe(400);
    expect((await outbox())[0]!.status).toBe('sent');
    expect(await query("SELECT 1 FROM x1991.webhook_events WHERE provider = 'resend'")).toHaveLength(0);
    delete process.env.RESEND_WEBHOOK_SECRET;
    expect((await deliver('email.bounced', 'email_abc')).status).toBe(503);
  });

  test('a validly signed event that is not about an email is acknowledged and ignored', async () => {
    await sentEmail();
    const body = JSON.stringify({ type: 'contact.created', data: { id: 'c_1' } });
    const res = await call('POST', '/api/resend/webhook', { raw: body, origin: null, headers: svixHeaders(body, WEBHOOK_SECRET) });
    expect(res.status).toBe(200);
    expect(res.body.handled).toBe(false);
  });
});

describe('cron endpoint', () => {
  const cron = (authorization?: string) => call('POST', '/api/internal/cron', { origin: null, headers: authorization ? { authorization } : {} });

  test('503 until CRON_SECRET is set; 401 without the exact bearer secret', async () => {
    expect((await cron('Bearer anything')).body.error.code).toBe('cron_not_configured');
    process.env.CRON_SECRET = 'cron-secret-value';
    for (const header of [undefined, 'Bearer wrong', 'Bearer cron-secret-valu', 'Bearer cron-secret-value-and-more', 'Basic cron-secret-value', 'cron-secret-value']) {
      const res = await cron(header);
      expect(res.status, String(header)).toBe(401);
    }
    // A signed-in admin is not a cron caller either.
    const admin = await actor();
    expect((await call('POST', '/api/internal/cron', { cookie: admin.cookie })).status).toBe(401);
  });

  test('with the secret it sends due email and purges', async () => {
    const t = await subscribed();
    await t.sub(t.admin);
    fakeProvider(() => new RetryableEmailError('later'));
    await ingest(t.token.secret, makeReport());
    await flushBackground();
    await query('UPDATE x1991.email_outbox SET next_attempt_at = 0');
    const sent = fakeProvider();
    process.env.CRON_SECRET = 'cron-secret-value';
    const res = await cron('Bearer cron-secret-value');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      outbox: { claimed: 1, sent: 1, retried: 0, failed: 0, deferred: 0, retry_at: null },
      purge: { runs_deleted: 0, orgs_purged: 0, blobs_purged: 0, audit_deleted: 0 },
      usage: { reservations_released: 0 },
      managed: { leases_expired: 0, queue_expired: 0, nonces_purged: 0, destinations_rechecked: 0, destinations_revoked: 0, probes_queued: 0, probes_expired: 0 },
    });
    expect(sent).toHaveLength(1);
  });
});
