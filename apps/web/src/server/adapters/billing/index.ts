/**
 * Billing port factory. BILLING_PROVIDER=stripe|local|none.
 *
 *   stripe → Stripe Checkout + Customer Portal + webhooks (test keys only).
 *   local  → no network: checkout applies the plan immediately and "redirects"
 *            straight back. Development only; becomes `none` in production.
 *   none   → billing endpoints report `configured: false`; checkout is 503.
 */
import { config } from '../../env.ts';
import { HttpError } from '../../errors.ts';
import { LIVE_KEY_MESSAGE, assertKeyPermitted, createStripeApi } from './stripe.ts';
import type { BillingApi, BillingStatus } from './types.ts';

export type { BillingApi, BillingStatus, CheckoutParams, ProviderSubscription } from './types.ts';

export function billingStatus(): BillingStatus {
  const provider = config.billingProvider;
  if (provider === 'none') return { provider, configured: false, reason: 'billing_disabled' };
  if (provider === 'local') return { provider, configured: true, reason: null };
  const key = config.stripe.secretKey;
  if (!key || (!config.stripe.pricePro && !config.stripe.priceTeam)) {
    return { provider, configured: false, reason: 'missing_configuration' };
  }
  try {
    assertKeyPermitted(key);
  } catch {
    return { provider, configured: false, reason: 'live_keys_not_permitted' };
  }
  return { provider, configured: true, reason: null };
}

let override: BillingApi | null = null;
let cached: { key: string; api: BillingApi } | null = null;

/** Test hook: replaces the Stripe HTTP client. The key/config checks still apply. */
export function setStripeApiForTests(api: BillingApi | null): void {
  override = api;
}

export function billingNotConfigured(status: BillingStatus = billingStatus()): HttpError {
  return new HttpError(
    503,
    'billing_not_configured',
    status.reason === 'live_keys_not_permitted' ? `Billing is disabled: ${LIVE_KEY_MESSAGE}` : 'Billing is not configured on this server',
    { reason: status.reason },
  );
}

/** The Stripe client; throws 503 `billing_not_configured` unless Stripe is the configured, permitted provider. */
export function getStripe(): BillingApi {
  const status = billingStatus();
  if (status.provider !== 'stripe' || !status.configured) throw billingNotConfigured(status);
  const key = config.stripe.secretKey as string;
  assertKeyPermitted(key);
  if (override) return override;
  const cacheKey = `${key}|${config.stripe.apiBase}`;
  if (cached?.key !== cacheKey) cached = { key: cacheKey, api: createStripeApi(key) };
  return cached.api;
}
