import { createHmac, timingSafeEqual } from 'node:crypto';
import { WebhookVerificationError } from './errors.ts';

const TOLERANCE_SECONDS = 5 * 60;

function header(headers: Headers | Record<string, string>, name: string): string | undefined {
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? undefined;
  for (const [key, value] of Object.entries(headers as Record<string, string>)) {
    if (key.toLowerCase() === name && typeof value === 'string') return value;
  }
  return undefined;
}

/**
 * Verifies a Resend webhook (Resend signs with Svix) and returns the parsed event.
 *
 * `rawBody` MUST be the exact bytes received (`await request.text()`), not re-serialised JSON.
 * Throws `WebhookVerificationError` on a bad secret, missing headers, a timestamp more than
 * five minutes from now, a signature mismatch, or a malformed payload.
 *
 * `id` in the result is the Svix delivery id (`svix-id`): it is stable across redeliveries of
 * the same event, so store it to deduplicate.
 */
export function verifyResendWebhook(
  rawBody: string,
  headers: Headers | Record<string, string>,
  secret: string,
): { type: string; id: string; data: { email_id: string; [key: string]: unknown } } {
  if (typeof secret !== 'string' || secret.trim() === '') {
    throw new WebhookVerificationError('invalid_secret', 'Webhook secret is not configured');
  }
  const encoded = secret.trim().replace(/^whsec_/, '');
  const key = Buffer.from(encoded, 'base64');
  if (key.length === 0 || !/^[A-Za-z0-9+/_-]+=*$/.test(encoded)) {
    throw new WebhookVerificationError('invalid_secret', 'Webhook secret is not valid base64');
  }

  const id = header(headers, 'svix-id');
  const timestamp = header(headers, 'svix-timestamp');
  const signatures = header(headers, 'svix-signature');
  if (!id || !timestamp || !signatures) {
    throw new WebhookVerificationError('missing_headers', 'Missing svix-id, svix-timestamp or svix-signature header');
  }
  if (typeof rawBody !== 'string') {
    throw new WebhookVerificationError('invalid_payload', 'Webhook body must be the raw request text');
  }

  if (!/^\d{1,12}$/.test(timestamp)) {
    throw new WebhookVerificationError('stale_timestamp', 'Webhook timestamp is not a valid Unix time');
  }
  const ageSeconds = Math.abs(Math.floor(Date.now() / 1000) - Number(timestamp));
  if (ageSeconds > TOLERANCE_SECONDS) {
    throw new WebhookVerificationError('stale_timestamp', 'Webhook timestamp is outside the 5-minute tolerance');
  }

  const expected = createHmac('sha256', key).update(`${id}.${timestamp}.${rawBody}`, 'utf8').digest();
  // The header may list several signatures (secret rotation): "v1,<base64> v1,<base64> v1a,<…>".
  let matched = false;
  for (const entry of signatures.split(/\s+/)) {
    const comma = entry.indexOf(',');
    if (comma === -1 || entry.slice(0, comma) !== 'v1') continue;
    const candidate = Buffer.from(entry.slice(comma + 1), 'base64');
    if (candidate.length === expected.length && timingSafeEqual(candidate, expected)) matched = true;
  }
  if (!matched) throw new WebhookVerificationError('invalid_signature', 'Webhook signature does not match');

  let event: unknown;
  try {
    event = JSON.parse(rawBody);
  } catch {
    throw new WebhookVerificationError('invalid_payload', 'Webhook body is not valid JSON');
  }
  if (event === null || typeof event !== 'object' || typeof (event as { type?: unknown }).type !== 'string') {
    throw new WebhookVerificationError('invalid_payload', 'Webhook event has no type');
  }
  const { type, data } = event as { type: string; data?: unknown };
  if (data === null || typeof data !== 'object' || typeof (data as { email_id?: unknown }).email_id !== 'string') {
    throw new WebhookVerificationError(
      'unsupported_event',
      `Webhook event "${type.slice(0, 80)}" is authentic but has no data.email_id`,
    );
  }
  return { type, id, data: data as { email_id: string; [key: string]: unknown } };
}
