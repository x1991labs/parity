/**
 * Stripe: a typed slice of the REST API over fetch (no SDK: trivially
 * mockable and Workers-friendly) and webhook signature verification.
 *
 * HARD SAFETY RULE: billing never initialises with a key that is not a
 * test-mode key (`sk_test_` / `rk_test_`) unless PARITY_ALLOW_LIVE_BILLING=1.
 * Prefer a restricted key (`rk_test_…`) from a dedicated sandbox.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../../env.ts';
import { HttpError } from '../../errors.ts';
import type { BillingApi, ProviderSubscription } from './types.ts';

export const LIVE_KEY_MESSAGE = 'live keys are not permitted in this build';

/** Throws unless the key is a test-mode key (or live billing is explicitly allowed). */
export function assertKeyPermitted(key: string): void {
  if (key.startsWith('sk_test_') || key.startsWith('rk_test_')) return;
  if (config.stripe.allowLive) return;
  throw new Error(LIVE_KEY_MESSAGE);
}

type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

function randomLetters(n: number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz';
  return Array.from(randomBytes(n), (b) => alphabet[b % 26]).join('');
}

/** Real client. `fetchImpl` is injectable; tests never reach api.stripe.com. */
export function createStripeApi(secretKey: string, fetchImpl: FetchLike = fetch): BillingApi {
  assertKeyPermitted(secretKey);

  async function call<T>(method: 'GET' | 'POST', path: string, params?: Record<string, string>, idempotencyKey?: string): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${secretKey}`,
      'Stripe-Version': config.stripe.apiVersion,
    };
    let body: string | undefined;
    if (method === 'POST') {
      headers['Content-Type'] = 'application/x-www-form-urlencoded';
      body = new URLSearchParams(params ?? {}).toString();
      if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey;
    }
    let res: Response;
    try {
      res = await fetchImpl(`${config.stripe.apiBase}${path}`, { method, headers, body, signal: AbortSignal.timeout(20_000) });
    } catch {
      throw new HttpError(502, 'billing_unavailable', 'The billing provider could not be reached');
    }
    const data = (await res.json().catch(() => ({}))) as { error?: { type?: string; code?: string } };
    if (!res.ok) {
      // Log the provider's error class only; never the key or request parameters.
      console.error(`[parity] stripe ${method} ${path.split('/').slice(0, 4).join('/')} failed: ${res.status} ${data.error?.type ?? ''} ${data.error?.code ?? ''}`);
      throw new HttpError(502, 'billing_unavailable', 'The billing provider rejected the request');
    }
    return data as T;
  }

  return {
    // The customer belongs to the organisation, not to a product: the idempotency key is per org.
    createCustomer: ({ email, name, orgId }) =>
      call('POST', '/v1/customers', { ...(email ? { email } : {}), name, 'metadata[org_id]': orgId }, `x1991-customer-${orgId}`),
    createCheckoutSession: (p) =>
      call('POST', '/v1/checkout/sessions', {
        mode: 'subscription',
        customer: p.customer,
        'line_items[0][price]': p.price,
        'line_items[0][quantity]': String(p.quantity),
        success_url: p.successUrl,
        cancel_url: p.cancelUrl,
        client_reference_id: p.orgId,
        'metadata[org_id]': p.orgId,
        'metadata[product]': p.product,
        'subscription_data[metadata][org_id]': p.orgId,
        'subscription_data[metadata][product]': p.product,
        integration_identifier: `${p.product}_checkout_${randomLetters(8)}`,
      }),
    createPortalSession: ({ customer, returnUrl }) =>
      call('POST', '/v1/billing_portal/sessions', { customer, return_url: returnUrl }),
    retrieveSubscription: (id) => call<ProviderSubscription>('GET', `/v1/subscriptions/${encodeURIComponent(id)}`),
  };
}

// ---- webhooks --------------------------------------------------------------

export const WEBHOOK_TOLERANCE_SECONDS = 300;

export interface StripeEvent {
  id: string;
  type: string;
  created: number;
  livemode?: boolean;
  data: { object: Record<string, unknown> };
}

const invalidSignature = (message: string) => new HttpError(400, 'invalid_signature', message);

/**
 * Verifies `Stripe-Signature` (scheme v1: HMAC-SHA256 over `${t}.${rawBody}`)
 * against the raw request bytes, in constant time, and returns the parsed event.
 */
export function verifyStripeWebhook(
  rawBody: Buffer,
  signatureHeader: string | null,
  secret: string,
  nowMs = Date.now(),
  toleranceSeconds = WEBHOOK_TOLERANCE_SECONDS,
): StripeEvent {
  if (!signatureHeader) throw invalidSignature('Missing signature');
  let timestamp: number | null = null;
  const signatures: string[] = [];
  for (const part of signatureHeader.split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === 't' && /^\d{1,12}$/.test(value)) timestamp = Number(value);
    else if (key === 'v1' && /^[0-9a-f]{64}$/i.test(value)) signatures.push(value.toLowerCase());
  }
  if (timestamp === null || signatures.length === 0) throw invalidSignature('Malformed signature');

  const expected = createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest();
  let match = false;
  for (const candidate of signatures.slice(0, 10)) {
    if (timingSafeEqual(expected, Buffer.from(candidate, 'hex'))) match = true;
  }
  if (!match) throw invalidSignature('Signature mismatch');
  if (Math.abs(nowMs / 1000 - timestamp) > toleranceSeconds) throw invalidSignature('Timestamp outside tolerance');

  let event: unknown;
  try {
    event = JSON.parse(rawBody.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_request', 'Webhook body is not valid JSON');
  }
  const e = event as Partial<StripeEvent> | null;
  if (
    !e ||
    typeof e.id !== 'string' ||
    typeof e.type !== 'string' ||
    typeof e.created !== 'number' ||
    typeof e.data?.object !== 'object' ||
    e.data.object === null
  ) {
    throw new HttpError(400, 'invalid_request', 'Webhook body is not a Stripe event');
  }
  return e as StripeEvent;
}

/** For tests and local tooling: builds a valid `Stripe-Signature` header. */
export function signStripePayload(payload: string, secret: string, timestampSeconds = Math.floor(Date.now() / 1000)): string {
  const sig = createHmac('sha256', secret).update(`${timestampSeconds}.${payload}`).digest('hex');
  return `t=${timestampSeconds},v1=${sig}`;
}
