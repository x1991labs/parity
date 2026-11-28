import { createHmac } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebhookVerificationError, verifyResendWebhook } from '../src/index.ts';

const NOW = 1_795_000_000; // seconds
const rawSecret = Buffer.from('parity-test-webhook-secret-0123456789');
const secret = `whsec_${rawSecret.toString('base64')}`;
const body = JSON.stringify({
  type: 'email.delivered',
  created_at: '2026-11-18T10:00:00.000Z',
  data: { email_id: 'e3b0c442-98fc-4c14-9afb-f4c8996fb924', to: ['dev@example.test'], subject: 'Hi' },
});

function sign(payload: string, id: string, timestamp: number, key: Buffer = rawSecret): string {
  return createHmac('sha256', key).update(`${id}.${timestamp}.${payload}`).digest('base64');
}
function headersFor(payload = body, id = 'msg_2abc', timestamp = NOW, key = rawSecret): Record<string, string> {
  return { 'svix-id': id, 'svix-timestamp': String(timestamp), 'svix-signature': `v1,${sign(payload, id, timestamp, key)}` };
}
function reasonOf(fn: () => unknown): string {
  try {
    fn();
  } catch (error) {
    expect(error).toBeInstanceOf(WebhookVerificationError);
    return (error as WebhookVerificationError).reason;
  }
  throw new Error('expected verifyResendWebhook to throw');
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW * 1000);
});
afterEach(() => vi.useRealTimers());

describe('verifyResendWebhook', () => {
  it('accepts a valid signature and returns the event with the svix delivery id', () => {
    const event = verifyResendWebhook(body, headersFor(), secret);
    expect(event.type).toBe('email.delivered');
    expect(event.id).toBe('msg_2abc');
    expect(event.data.email_id).toBe('e3b0c442-98fc-4c14-9afb-f4c8996fb924');
    expect(event.data.subject).toBe('Hi');
  });

  it('accepts Headers objects and case-insensitive record keys', () => {
    expect(verifyResendWebhook(body, new Headers(headersFor()), secret).id).toBe('msg_2abc');
    const h = headersFor();
    const upper = { 'Svix-Id': h['svix-id']!, 'SVIX-TIMESTAMP': h['svix-timestamp']!, 'Svix-Signature': h['svix-signature']! };
    expect(verifyResendWebhook(body, upper, secret).id).toBe('msg_2abc');
  });

  it('accepts a secret without the whsec_ prefix', () => {
    expect(verifyResendWebhook(body, headersFor(), rawSecret.toString('base64')).id).toBe('msg_2abc');
  });

  it('rejects a tampered body', () => {
    const tampered = body.replace('email.delivered', 'email.bounced');
    expect(reasonOf(() => verifyResendWebhook(tampered, headersFor(), secret))).toBe('invalid_signature');
  });

  it('rejects a tampered id or timestamp', () => {
    expect(reasonOf(() => verifyResendWebhook(body, { ...headersFor(), 'svix-id': 'msg_other' }, secret))).toBe('invalid_signature');
    expect(
      reasonOf(() => verifyResendWebhook(body, { ...headersFor(), 'svix-timestamp': String(NOW + 1) }, secret)),
    ).toBe('invalid_signature');
  });

  it('rejects the wrong secret', () => {
    const other = `whsec_${Buffer.from('a-completely-different-secret-value!!').toString('base64')}`;
    expect(reasonOf(() => verifyResendWebhook(body, headersFor(), other))).toBe('invalid_signature');
  });

  it('rejects stale and future timestamps beyond five minutes, accepts the boundary', () => {
    expect(reasonOf(() => verifyResendWebhook(body, headersFor(body, 'msg_2abc', NOW - 301), secret))).toBe('stale_timestamp');
    expect(reasonOf(() => verifyResendWebhook(body, headersFor(body, 'msg_2abc', NOW + 301), secret))).toBe('stale_timestamp');
    expect(verifyResendWebhook(body, headersFor(body, 'msg_2abc', NOW - 300), secret).id).toBe('msg_2abc');
    expect(
      reasonOf(() => verifyResendWebhook(body, { ...headersFor(), 'svix-timestamp': 'yesterday' }, secret)),
    ).toBe('stale_timestamp');
  });

  it('accepts when any one of several signatures matches', () => {
    const good = sign(body, 'msg_2abc', NOW);
    const bad = sign(body, 'msg_2abc', NOW, Buffer.from('rotated-out-secret'));
    const h = { ...headersFor(), 'svix-signature': `v1,${bad} v1a,ignored-asymmetric-scheme v1,${good}` };
    expect(verifyResendWebhook(body, h, secret).id).toBe('msg_2abc');
  });

  it('rejects when none of several signatures match, or the scheme is not v1', () => {
    const bad = sign(body, 'msg_2abc', NOW, Buffer.from('rotated-out-secret'));
    expect(reasonOf(() => verifyResendWebhook(body, { ...headersFor(), 'svix-signature': `v1,${bad} v1,${bad}` }, secret))).toBe(
      'invalid_signature',
    );
    const good = sign(body, 'msg_2abc', NOW);
    expect(reasonOf(() => verifyResendWebhook(body, { ...headersFor(), 'svix-signature': `v2,${good}` }, secret))).toBe(
      'invalid_signature',
    );
    expect(reasonOf(() => verifyResendWebhook(body, { ...headersFor(), 'svix-signature': good }, secret))).toBe('invalid_signature');
  });

  it('rejects missing headers and an empty secret', () => {
    const { 'svix-signature': _omit, ...withoutSignature } = headersFor();
    expect(reasonOf(() => verifyResendWebhook(body, withoutSignature, secret))).toBe('missing_headers');
    expect(reasonOf(() => verifyResendWebhook(body, {}, secret))).toBe('missing_headers');
    expect(reasonOf(() => verifyResendWebhook(body, headersFor(), ''))).toBe('invalid_secret');
    expect(reasonOf(() => verifyResendWebhook(body, headersFor(), 'whsec_'))).toBe('invalid_secret');
  });

  it('rejects correctly signed but malformed payloads', () => {
    expect(reasonOf(() => verifyResendWebhook('not json', headersFor('not json'), secret))).toBe('invalid_payload');
    const noType = JSON.stringify({ data: { email_id: 'x' } });
    expect(reasonOf(() => verifyResendWebhook(noType, headersFor(noType), secret))).toBe('invalid_payload');
  });

  it('flags authentic events without an email id as unsupported_event', () => {
    const contact = JSON.stringify({ type: 'contact.created', data: { id: 'c_1' } });
    expect(reasonOf(() => verifyResendWebhook(contact, headersFor(contact), secret))).toBe('unsupported_event');
  });
});
