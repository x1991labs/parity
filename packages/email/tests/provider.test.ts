import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PermanentEmailError,
  RetryableEmailError,
  clearLocalOutbox,
  createEmailProvider,
  localOutbox,
  type EmailMessage,
} from '../src/index.ts';

const API_KEY = 're_test_SECRETKEY_do_not_leak_123';
const message: EmailMessage = {
  from: 'Parity <notifications@mail.x1991labs.com>',
  to: 'dev@example.test',
  subject: 'Behaviour changed in shop-api — 3 of 142 scenarios',
  html: '<p>hello</p>',
  text: 'hello',
  idempotencyKey: 'notif_01JD8Z4K7Q/attempt-agnostic',
};

type FetchArgs = [input: string | URL | Request, init?: RequestInit];
function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });
}
function resend(fetchImpl: (...args: FetchArgs) => Promise<Response>, env: Record<string, string | undefined> = {}) {
  const fetch = vi.fn(fetchImpl);
  const provider = createEmailProvider({ RESEND_API_KEY: API_KEY, ...env }, { fetch: fetch as unknown as typeof globalThis.fetch });
  return { provider, fetch };
}
async function failure(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error('expected send() to reject');
}

beforeEach(() => clearLocalOutbox());
afterEach(() => vi.useRealTimers());

describe('createEmailProvider selection', () => {
  const noFetch = { fetch: (() => Promise.reject(new Error('no network in tests'))) as typeof fetch };

  it('defaults to resend when RESEND_API_KEY is set, else local', () => {
    expect(createEmailProvider({ RESEND_API_KEY: API_KEY }, noFetch).name).toBe('resend');
    expect(createEmailProvider({}).name).toBe('local');
    expect(createEmailProvider({ RESEND_API_KEY: '  ' }).name).toBe('local');
  });

  it('honours EMAIL_PROVIDER', () => {
    expect(createEmailProvider({ EMAIL_PROVIDER: 'local', RESEND_API_KEY: API_KEY }).name).toBe('local');
    expect(createEmailProvider({ EMAIL_PROVIDER: 'resend', RESEND_API_KEY: API_KEY }, noFetch).name).toBe('resend');
    expect(createEmailProvider({ EMAIL_PROVIDER: ' Resend ', RESEND_API_KEY: API_KEY }, noFetch).name).toBe('resend');
  });

  it('fails loudly on resend without a key or an unknown provider', () => {
    expect(() => createEmailProvider({ EMAIL_PROVIDER: 'resend' })).toThrow(/RESEND_API_KEY/);
    expect(() => createEmailProvider({ EMAIL_PROVIDER: 'sendgrid' })).toThrow(/Unknown EMAIL_PROVIDER/);
  });
});

describe('resend provider request', () => {
  it('POSTs the documented shape with bearer auth and the idempotency key', async () => {
    const { provider, fetch } = resend(async () => json(200, { id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' }));
    const result = await provider.send({
      ...message,
      tags: { product: 'parity', template: 'parity/run-failed', 'org id': 'org_2x!', empty: '' },
      headers: { 'List-Unsubscribe': '<https://parity.example.test/u?t=1>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
    });
    expect(result).toEqual({ id: '49a3999c-0ce1-4ea6-ab68-afcd6dc2e794' });
    expect(fetch).toHaveBeenCalledTimes(1);

    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('https://api.resend.com/emails');
    expect(init?.method).toBe('POST');
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization')).toBe(`Bearer ${API_KEY}`);
    expect(headers.get('content-type')).toBe('application/json');
    expect(headers.get('idempotency-key')).toBe('notif_01JD8Z4K7Q/attempt-agnostic');
    expect(JSON.parse(String(init?.body))).toEqual({
      from: 'Parity <notifications@mail.x1991labs.com>',
      to: ['dev@example.test'],
      subject: 'Behaviour changed in shop-api — 3 of 142 scenarios',
      html: '<p>hello</p>',
      text: 'hello',
      headers: { 'List-Unsubscribe': '<https://parity.example.test/u?t=1>', 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' },
      tags: [
        { name: 'product', value: 'parity' },
        { name: 'template', value: 'parity_run-failed' },
        { name: 'org_id', value: 'org_2x_' },
      ],
    });
  });

  it('omits tags and headers when there are none', async () => {
    const { provider, fetch } = resend(async () => json(200, { id: 'abc' }));
    await provider.send(message);
    const sent = JSON.parse(String(fetch.mock.calls[0]![1]?.body));
    expect(sent).not.toHaveProperty('tags');
    expect(sent).not.toHaveProperty('headers');
  });

  it('honours RESEND_API_BASE_URL', async () => {
    const { provider, fetch } = resend(async () => json(200, { id: 'abc' }), { RESEND_API_BASE_URL: 'http://127.0.0.1:9911/resend/' });
    await provider.send(message);
    expect(fetch.mock.calls[0]![0]).toBe('http://127.0.0.1:9911/resend/emails');
  });
});

describe('resend provider error classification', () => {
  const cases: [number, unknown, Record<string, string>, 'ok' | 'retryable' | 'permanent'][] = [
    [200, { id: 'abc' }, {}, 'ok'],
    [202, { id: 'abc' }, {}, 'ok'],
    [400, { statusCode: 400, name: 'validation_error', message: 'Invalid `from` field.' }, {}, 'permanent'],
    [401, { statusCode: 401, name: 'missing_api_key', message: 'Missing API key.' }, {}, 'permanent'],
    [403, { statusCode: 403, name: 'invalid_api_key', message: `API key ${API_KEY} is invalid` }, {}, 'permanent'],
    [404, { statusCode: 404, name: 'not_found', message: 'Not found' }, {}, 'permanent'],
    [408, {}, {}, 'retryable'],
    [409, { statusCode: 409, name: 'concurrent_idempotent_requests', message: 'Same key in progress' }, {}, 'retryable'],
    [409, { statusCode: 409, name: 'invalid_idempotent_request', message: 'Key reused with a different payload' }, {}, 'permanent'],
    [422, { statusCode: 422, name: 'validation_error', message: 'The `to` field is invalid.' }, {}, 'permanent'],
    [429, { statusCode: 429, name: 'rate_limit_exceeded', message: 'Too many requests' }, { 'retry-after': '7' }, 'retryable'],
    [500, { statusCode: 500, name: 'internal_server_error', message: 'boom' }, {}, 'retryable'],
    [502, '<html>Bad gateway</html>', {}, 'retryable'],
    [503, {}, {}, 'retryable'],
  ];

  it.each(cases)('%i %j → %s', async (status, body, headers, expected) => {
    const { provider } = resend(async () => json(status, body, headers));
    if (expected === 'ok') {
      await expect(provider.send(message)).resolves.toEqual({ id: 'abc' });
      return;
    }
    const error = await failure(provider.send(message));
    expect(error.message).not.toContain(API_KEY);
    expect(error.message).toContain(String(status));
    if (expected === 'retryable') {
      expect(error).toBeInstanceOf(RetryableEmailError);
    } else {
      expect(error).toBeInstanceOf(PermanentEmailError);
      expect((error as PermanentEmailError).status).toBe(status);
    }
  });

  it('exposes retry-after on 429 (seconds or HTTP date) and omits it when absent', async () => {
    const seconds = await failure(resend(async () => json(429, {}, { 'retry-after': '7' })).provider.send(message));
    expect((seconds as RetryableEmailError).retryAfterSeconds).toBe(7);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-28T12:00:00Z'));
    const date = await failure(
      resend(async () => json(429, {}, { 'retry-after': 'Sat, 28 Nov 2026 12:00:30 GMT' })).provider.send(message),
    );
    expect((date as RetryableEmailError).retryAfterSeconds).toBe(30);
    vi.useRealTimers();

    const none = await failure(resend(async () => json(429, {})).provider.send(message));
    expect(none).toBeInstanceOf(RetryableEmailError);
    expect((none as RetryableEmailError).retryAfterSeconds).toBeUndefined();
  });

  it("includes Resend's error message for permanent failures", async () => {
    const error = await failure(
      resend(async () => json(422, { name: 'validation_error', message: 'The `to` field is invalid.' })).provider.send(message),
    );
    expect(error.message).toBe('Resend responded 422 (validation_error): The `to` field is invalid.');
  });

  it('treats a thrown fetch error as retryable, without leaking the key', async () => {
    const { provider } = resend(async () => {
      throw new TypeError(`fetch failed for Authorization: Bearer ${API_KEY}`);
    });
    const error = await failure(provider.send(message));
    expect(error).toBeInstanceOf(RetryableEmailError);
    expect(error.message).toContain('fetch failed');
    expect(error.message).not.toContain(API_KEY);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(API_KEY);
  });

  it('aborts after 10 seconds and reports a retryable timeout', async () => {
    vi.useFakeTimers();
    const { provider, fetch } = resend(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => reject(new DOMException('This operation was aborted', 'AbortError')));
        }),
    );
    const pending = failure(provider.send(message));
    await vi.advanceTimersByTimeAsync(9_999);
    expect(fetch.mock.calls[0]![1]?.signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const error = await pending;
    expect(error).toBeInstanceOf(RetryableEmailError);
    expect(error.message).toMatch(/timed out after 10s/);
  });

  it('treats a 2xx without an id as retryable (the idempotency key makes the retry safe)', async () => {
    const error = await failure(resend(async () => json(200, {})).provider.send(message));
    expect(error).toBeInstanceOf(RetryableEmailError);
  });
});

describe.each(['resend', 'local'] as const)('message validation (%s)', (name) => {
  function make(env: Record<string, string | undefined> = {}) {
    const fetch = vi.fn(async () => json(200, { id: 'abc' }));
    const provider = createEmailProvider(
      { EMAIL_PROVIDER: name, RESEND_API_KEY: API_KEY, ...env },
      { fetch: fetch as unknown as typeof globalThis.fetch },
    );
    return { provider, fetch };
  }
  async function rejected(over: Partial<EmailMessage>, env?: Record<string, string | undefined>): Promise<Error> {
    const { provider, fetch } = make(env);
    const error = await failure(provider.send({ ...message, ...over }));
    expect(error).toBeInstanceOf(PermanentEmailError);
    expect(fetch).not.toHaveBeenCalled();
    expect(localOutbox()).toHaveLength(0);
    return error;
  }

  it('rejects CR/LF header injection in subject, from, to, headers and the idempotency key', async () => {
    await rejected({ subject: 'Hello\r\nBcc: attacker@evil.test' });
    await rejected({ subject: 'Hello\nX-Injected: 1' });
    await rejected({ from: 'Parity <notifications@mail.x1991labs.com>\r\nBcc: attacker@evil.test' });
    await rejected({ to: 'dev@example.test\r\nBcc: attacker@evil.test' });
    await rejected({ headers: { 'X-Entity-Ref': 'abc\r\nBcc: attacker@evil.test' } });
    await rejected({ headers: { 'X-Bad\r\nBcc': 'attacker@evil.test' } });
    await rejected({ idempotencyKey: 'key\r\nX-Injected: 1' });
  });

  it('rejects headers that would re-route the message', async () => {
    await rejected({ headers: { Bcc: 'attacker@evil.test' } });
    await rejected({ headers: { 'reply-to': 'attacker@evil.test' } });
  });

  it('requires a single plausible recipient', async () => {
    for (const to of ['', 'not-an-address', 'a@b', 'a@b.test, c@d.test', 'a@b.test;c@d.test', 'Dev <dev@example.test>', 'a b@c.test', '@example.test']) {
      await rejected({ to });
    }
  });

  it('rejects a malformed from, missing parts and over-long idempotency keys', async () => {
    await rejected({ from: 'Parity' });
    await rejected({ from: 'Parity <notifications@mail.x1991labs.com>, Evil <evil@evil.test>' });
    await rejected({ subject: '' });
    await rejected({ html: '' });
    await rejected({ idempotencyKey: '' });
    await rejected({ idempotencyKey: 'k'.repeat(257) });
  });

  it('enforces EMAIL_ALLOWED_FROM_DOMAINS when set', async () => {
    const env = { EMAIL_ALLOWED_FROM_DOMAINS: 'mail.x1991labs.com, Mail.Example.test' };
    const error = await rejected({ from: 'Parity <notifications@evil.test>' }, env);
    expect(error.message).toContain('evil.test');
    await rejected({ from: 'notifications@x1991labs.com' }, env); // parent domain is not implied
    await rejected({ from: 'a@mail.x1991labs.com.evil.test' }, env);

    await expect(make(env).provider.send(message)).resolves.toHaveProperty('id');
    await expect(make(env).provider.send({ ...message, idempotencyKey: 'k2', from: 'x@MAIL.example.TEST' })).resolves.toHaveProperty('id');
  });

  it('allows any syntactically valid from when the allow-list is unset', async () => {
    await expect(make().provider.send({ ...message, from: 'someone@other.test' })).resolves.toHaveProperty('id');
  });
});

describe('local provider', () => {
  it('stores messages in memory without touching the network', async () => {
    const fetch = vi.fn();
    const provider = createEmailProvider({ EMAIL_PROVIDER: 'local' }, { fetch: fetch as unknown as typeof globalThis.fetch });
    const { id } = await provider.send(message);
    expect(id).toMatch(/^local_[0-9a-f-]{36}$/);
    expect(fetch).not.toHaveBeenCalled();
    expect(localOutbox()).toHaveLength(1);
    expect(localOutbox()[0]).toMatchObject({ id, message });
    expect(Number.isNaN(Date.parse(localOutbox()[0]!.sentAt))).toBe(false);
  });

  it('is idempotent: the same key returns the same id and stores once, across provider instances', async () => {
    const a = createEmailProvider({ EMAIL_PROVIDER: 'local' });
    const b = createEmailProvider({});
    const first = await a.send(message);
    const second = await a.send({ ...message, subject: 'retried with a different subject' });
    const third = await b.send(message);
    expect(second.id).toBe(first.id);
    expect(third.id).toBe(first.id);
    expect(localOutbox()).toHaveLength(1);
    expect(localOutbox()[0]!.message.subject).toBe(message.subject);

    const other = await a.send({ ...message, idempotencyKey: 'another-key' });
    expect(other.id).not.toBe(first.id);
    expect(localOutbox()).toHaveLength(2);
  });

  it('clearLocalOutbox forgets messages and keys', async () => {
    const provider = createEmailProvider({});
    const first = await provider.send(message);
    clearLocalOutbox();
    expect(localOutbox()).toHaveLength(0);
    expect((await provider.send(message)).id).not.toBe(first.id);
  });

  it('writes <id>.html and <id>.json when EMAIL_LOCAL_DIR is set, once per key', async () => {
    const root = await mkdtemp(join(tmpdir(), 'x1991-email-'));
    const dir = join(root, 'nested', 'outbox');
    try {
      const provider = createEmailProvider({ EMAIL_PROVIDER: 'local', EMAIL_LOCAL_DIR: dir });
      const { id } = await provider.send({ ...message, tags: { product: 'parity' } });
      await provider.send({ ...message, tags: { product: 'parity' } });
      expect((await readdir(dir)).sort()).toEqual([`${id}.html`, `${id}.json`]);
      expect(await readFile(join(dir, `${id}.html`), 'utf8')).toBe('<p>hello</p>');
      const meta = JSON.parse(await readFile(join(dir, `${id}.json`), 'utf8'));
      expect(meta).toMatchObject({ id, to: 'dev@example.test', subject: message.subject, text: 'hello', tags: { product: 'parity' } });
      expect(meta).not.toHaveProperty('html');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
