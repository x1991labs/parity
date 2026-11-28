/**
 * Billing for Parity on the shared x1991 billing tables.
 *
 *   x1991.billing_customers  one provider customer per organisation (all products)
 *   x1991.subscriptions      one row per (organisation, product); ours is product = 'parity'
 *
 * Plan → capability mapping is NOT here; it lives in entitlements.ts. This
 * module only decides which Parity plan an organisation is on.
 */
import { z } from 'zod';
import type { BillingResponse, RedirectResponse } from '../lib/api-types.ts';
import { requireOrg, type AuthContext } from './access.ts';
import { capture } from './adapters/analytics/index.ts';
import { billingNotConfigured, billingStatus, getStripe, type ProviderSubscription } from './adapters/billing/index.ts';
import { verifyStripeWebhook, type StripeEvent } from './adapters/billing/stripe.ts';
import { actorOf, recordAudit } from './audit.ts';
import { exec, maybeOne, one, tx } from './db.ts';
import { PLANS, PLAN_DEFINITIONS, entitlementsFor, planOf, type Plan } from './entitlements.ts';
import { PRODUCT, config } from './env.ts';
import { HttpError, conflict, notFound } from './errors.ts';
import { isoOrNull, parse, readBody } from './http.ts';
import { claimWebhookEvent, loadOrg } from './platform.ts';

const returnPath = z
  .string()
  .max(500)
  .regex(/^\/(?!\/)[^\\]*$/, 'must be an app-relative path')
  .optional();

function priceFor(plan: 'pro' | 'team'): string | null {
  return plan === 'pro' ? config.stripe.pricePro : config.stripe.priceTeam;
}

function planForPrice(priceId: string | undefined): Plan | null {
  if (!priceId) return null;
  if (priceId === config.stripe.pricePro) return 'pro';
  if (priceId === config.stripe.priceTeam) return 'team';
  return null;
}

/** People known in the organisation (mirror of Clerk memberships). */
export async function seatsUsed(orgId: string): Promise<number> {
  return (await one<{ n: number }>('SELECT COUNT(*)::int AS n FROM x1991.memberships WHERE org_id = $1', [orgId])).n;
}

// ---- subscription state -----------------------------------------------------

export interface SubscriptionRow {
  plan: string;
  status: string | null;
  seats: number | null;
  provider: string | null;
  provider_subscription_id: string | null;
  current_period_end: number | null;
  cancel_at_period_end: boolean;
  last_event_at: number;
}

const NO_SUBSCRIPTION: SubscriptionRow = {
  plan: 'free',
  status: null,
  seats: null,
  provider: null,
  provider_subscription_id: null,
  current_period_end: null,
  cancel_at_period_end: false,
  last_event_at: 0,
};

async function loadSubscription(orgId: string, lock = false): Promise<SubscriptionRow> {
  const row = await maybeOne<SubscriptionRow>(
    `SELECT plan, status, seats, provider, provider_subscription_id, current_period_end, cancel_at_period_end, last_event_at
       FROM x1991.subscriptions WHERE org_id = $1 AND product = $2${lock ? ' FOR UPDATE' : ''}`,
    [orgId, PRODUCT],
  );
  return row ?? NO_SUBSCRIPTION;
}

interface PlanActor {
  source: 'stripe' | 'local' | 'seed';
  userId?: string;
  email?: string;
  eventId?: string;
  ip?: string | null;
}

/** The single place an organisation's Parity plan changes. Audited when anything visible changes. */
export async function setSubscription(orgId: string, next: Partial<SubscriptionRow> & { plan: Plan }, actor: PlanActor): Promise<void> {
  let changed = false;
  await tx(async () => {
    // Serialise plan changes per organisation.
    await exec('SELECT 1 FROM x1991.organizations WHERE id = $1 FOR UPDATE', [orgId]);
    const prev = await loadSubscription(orgId, true);
    const row: SubscriptionRow = { ...prev, ...next };
    const now = Date.now();
    await exec(
      `INSERT INTO x1991.subscriptions (org_id, product, plan, status, seats, provider, provider_subscription_id,
                                        current_period_end, cancel_at_period_end, last_event_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
       ON CONFLICT (org_id, product) DO UPDATE SET
         plan = EXCLUDED.plan, status = EXCLUDED.status, seats = EXCLUDED.seats, provider = EXCLUDED.provider,
         provider_subscription_id = EXCLUDED.provider_subscription_id, current_period_end = EXCLUDED.current_period_end,
         cancel_at_period_end = EXCLUDED.cancel_at_period_end, last_event_at = EXCLUDED.last_event_at,
         updated_at = EXCLUDED.updated_at`,
      [orgId, PRODUCT, row.plan, row.status, row.seats, row.provider, row.provider_subscription_id, row.current_period_end,
        row.cancel_at_period_end, row.last_event_at, now],
    );
    const before = { plan: planOf(prev), subscription_status: prev.status, seats: prev.seats };
    const after = { plan: row.plan, subscription_status: row.status, seats: row.seats };
    if (JSON.stringify(before) !== JSON.stringify(after)) {
      changed = before.plan !== after.plan;
      await recordAudit({
        orgId,
        actor: { userId: actor.userId, email: actor.email },
        action: 'plan.change',
        targetType: 'org',
        targetId: orgId,
        metadata: { source: actor.source, product: PRODUCT, before, after, ...(actor.eventId ? { provider_event: actor.eventId } : {}) },
        ip: actor.ip ?? null,
      });
    }
  });
  if (changed) capture('plan_changed', { userId: actor.userId, orgId, properties: { plan: next.plan, source: actor.source } });
}

// ---- read -------------------------------------------------------------------

export async function getBilling(auth: AuthContext, orgRef: string): Promise<BillingResponse> {
  const { org } = requireOrg(auth, orgRef, 'admin');
  const status = billingStatus();
  const sub = await loadSubscription(org.id);
  const customer = await maybeOne('SELECT 1 AS ok FROM x1991.billing_customers WHERE org_id = $1 AND provider = $2', [org.id, status.provider]);
  return {
    provider: status.provider,
    configured: status.configured,
    reason: status.reason,
    dev_plan_switch: status.provider === 'local',
    plan: planOf(sub),
    subscription_status: sub.status,
    seats: sub.seats,
    seats_used: await seatsUsed(org.id),
    current_period_end: isoOrNull(sub.current_period_end),
    cancel_at_period_end: sub.cancel_at_period_end === true,
    has_customer: Boolean(customer),
    plans: PLANS.map((id) => ({
      id,
      name: PLAN_DEFINITIONS[id].name,
      price: PLAN_DEFINITIONS[id].price,
      entitlements: entitlementsFor(id),
      purchasable:
        id !== 'free' && status.configured && (status.provider === 'local' || priceFor(id) !== null),
    })),
  };
}

// ---- checkout / portal -----------------------------------------------------

const checkoutSchema = z.object({
  plan: z.enum(['pro', 'team']),
  seats: z.number().int().min(1).max(500).optional(),
  return_path: returnPath,
});

const ACTIVE_STATUSES = new Set(['active', 'trialing', 'past_due']);

function withParam(url: string, param: string): string {
  return `${url}${url.includes('?') ? '&' : '?'}${param}`;
}

async function localPlan(auth: AuthContext, orgId: string, plan: Plan, seats: number | undefined, ip: string | null): Promise<void> {
  await setSubscription(
    orgId,
    {
      plan,
      status: plan === 'free' ? null : 'active',
      seats: plan === 'team' ? (seats ?? Math.max(5, await seatsUsed(orgId))) : null,
      provider: 'local',
      provider_subscription_id: null,
      current_period_end: null,
      cancel_at_period_end: false,
    },
    { source: 'local', userId: auth.user.id, email: auth.user.email, ip },
  );
}

export async function createCheckout(auth: AuthContext, orgRef: string, body: unknown, origin: string, ip: string | null = null): Promise<RedirectResponse> {
  const { org } = requireOrg(auth, orgRef, 'admin');
  const input = parse(checkoutSchema, body);
  const status = billingStatus();
  if (!status.configured) throw billingNotConfigured(status);
  const back = `${origin}${input.return_path ?? '/'}`;

  if (status.provider === 'local') {
    // No network, no payment: the plan changes immediately and the "checkout" returns at once.
    await localPlan(auth, org.id, input.plan, input.seats, ip);
    capture('checkout_started', { userId: auth.user.id, orgId: org.id, properties: { plan: input.plan, provider: 'local' } });
    return { url: withParam(back, 'checkout=success') };
  }

  const stripe = getStripe();
  const price = priceFor(input.plan);
  if (!price) {
    throw new HttpError(503, 'billing_not_configured', `No price is configured for the ${input.plan} plan`, {
      reason: 'missing_configuration',
    });
  }
  const sub = await loadSubscription(org.id);
  if (sub.provider === 'stripe' && sub.provider_subscription_id && ACTIVE_STATUSES.has(sub.status ?? '')) {
    throw conflict('already_subscribed', 'This organisation already has a subscription; manage it in the billing portal');
  }
  const used = await seatsUsed(org.id);
  const quantity = input.plan === 'team' ? (input.seats ?? Math.max(1, used)) : 1;
  if (input.plan === 'team' && quantity < used) {
    throw new HttpError(400, 'invalid_request', `seats must cover the ${used} current members`);
  }

  const customerRow = async () =>
    maybeOne<{ provider_customer_id: string }>(
      "SELECT provider_customer_id FROM x1991.billing_customers WHERE org_id = $1 AND provider = 'stripe'",
      [org.id],
    );
  let customer = (await customerRow())?.provider_customer_id;
  if (!customer) {
    // Create the customer first so webhooks resolve the organisation by customer id. The create
    // call carries an idempotency key per organisation, so a concurrent checkout gets the same customer.
    const createdId = (await stripe.createCustomer({ email: auth.user.email, name: org.name, orgId: org.id })).id;
    await exec(
      `INSERT INTO x1991.billing_customers (org_id, provider, provider_customer_id, created_at) VALUES ($1, 'stripe', $2, $3)
       ON CONFLICT (org_id, provider) DO NOTHING`,
      [org.id, createdId, Date.now()],
    );
    customer = (await customerRow())?.provider_customer_id ?? createdId;
  }
  const session = await stripe.createCheckoutSession({
    customer,
    price,
    quantity,
    successUrl: withParam(back, 'checkout=success'),
    cancelUrl: withParam(back, 'checkout=cancelled'),
    orgId: org.id,
    product: PRODUCT,
  });
  if (!session.url) throw new HttpError(502, 'billing_unavailable', 'The billing provider did not return a checkout URL');
  await recordAudit({
    orgId: org.id,
    actor: actorOf(auth),
    action: 'billing.checkout_started',
    targetType: 'org',
    targetId: org.id,
    metadata: { plan: input.plan, seats: quantity },
    ip,
  });
  capture('checkout_started', { userId: auth.user.id, orgId: org.id, properties: { plan: input.plan, provider: 'stripe' } });
  return { url: session.url };
}

const portalSchema = z.object({ return_path: returnPath });

export async function createPortal(auth: AuthContext, orgRef: string, body: unknown, origin: string): Promise<RedirectResponse> {
  const { org } = requireOrg(auth, orgRef, 'admin');
  const input = parse(portalSchema, body);
  const status = billingStatus();
  if (!status.configured) throw billingNotConfigured(status);
  const returnUrl = `${origin}${input.return_path ?? '/'}`;
  if (status.provider === 'local') return { url: returnUrl };
  const stripe = getStripe();
  const row = await maybeOne<{ provider_customer_id: string }>(
    "SELECT provider_customer_id FROM x1991.billing_customers WHERE org_id = $1 AND provider = 'stripe'",
    [org.id],
  );
  if (!row) throw conflict('no_customer', 'This organisation has no billing account yet');
  const session = await stripe.createPortalSession({ customer: row.provider_customer_id, returnUrl });
  await recordAudit({ orgId: org.id, actor: actorOf(auth), action: 'billing.portal_opened', targetType: 'org', targetId: org.id });
  return { url: session.url };
}

// ---- local provider: plan switch -------------------------------------------

const devPlanSchema = z.object({
  plan: z.enum(['free', 'pro', 'team']),
  seats: z.number().int().min(1).max(500).optional(),
});

export async function setDevPlan(auth: AuthContext, orgRef: string, body: unknown, ip: string | null = null): Promise<BillingResponse> {
  // Exists only with the local billing provider (never in production).
  if (billingStatus().provider !== 'local') throw notFound();
  const { org } = requireOrg(auth, orgRef, 'admin');
  const input = parse(devPlanSchema, body);
  await localPlan(auth, org.id, input.plan, input.seats, ip);
  return getBilling({ ...auth, org: (await loadOrg(org.id)) ?? org }, org.id);
}

// ---- Stripe webhooks ---------------------------------------------------------

export interface WebhookResult {
  received: true;
  duplicate: boolean;
  handled: boolean;
}

function idOf(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && typeof (value as { id?: unknown }).id === 'string') {
    return (value as { id: string }).id;
  }
  return null;
}

/** Locks the customer row: plan changes for one organisation are applied one at a time. */
async function orgIdByCustomer(customer: string | null): Promise<string | null> {
  if (!customer) return null;
  const row = await maybeOne<{ org_id: string }>(
    "SELECT org_id FROM x1991.billing_customers WHERE provider = 'stripe' AND provider_customer_id = $1 FOR UPDATE",
    [customer],
  );
  return row?.org_id ?? null;
}

/** Maps a subscription object onto the organisation's Parity plan. Returns false when it does not apply. */
async function applySubscription(orgId: string, sub: ProviderSubscription, event: StripeEvent, deleted: boolean): Promise<boolean> {
  // The Stripe account and the customer are shared by all x1991 products:
  // subscriptions that belong to another product are not ours to apply.
  const product = sub.metadata?.product;
  if (product && product !== PRODUCT) return false;
  const current = await loadSubscription(orgId, true);
  const eventAt = event.created * 1000;
  if (eventAt < current.last_event_at) return false; // out-of-order delivery of an older state
  const item = sub.items?.data?.[0];
  const plan = planForPrice(item?.price?.id);
  const isCurrent = current.provider === 'stripe' && current.provider_subscription_id === sub.id;
  const ours = isCurrent || product === PRODUCT || plan !== null;
  if (!ours) return false;
  const live = !deleted && ACTIVE_STATUSES.has(sub.status);
  // A stale, different subscription ending must not downgrade the current one.
  const hasOther = current.provider === 'stripe' && current.provider_subscription_id !== null && !isCurrent;
  if (!live && hasOther) return false;

  if (!live) {
    await setSubscription(
      orgId,
      {
        plan: 'free',
        status: deleted ? 'canceled' : sub.status,
        seats: null,
        provider: 'stripe',
        provider_subscription_id: deleted ? null : sub.id,
        current_period_end: null,
        cancel_at_period_end: false,
        last_event_at: eventAt,
      },
      { source: 'stripe', eventId: event.id },
    );
    return true;
  }
  if (!plan) {
    console.warn('[parity] stripe subscription uses a price that is not mapped to a Parity plan; ignoring');
    return false;
  }
  const periodEnd = item?.current_period_end ?? sub.current_period_end;
  await setSubscription(
    orgId,
    {
      plan,
      status: sub.status,
      seats: plan === 'team' ? Math.max(1, item?.quantity ?? 1) : null,
      provider: 'stripe',
      provider_subscription_id: sub.id,
      current_period_end: typeof periodEnd === 'number' ? periodEnd * 1000 : null,
      cancel_at_period_end: sub.cancel_at_period_end === true,
      last_event_at: eventAt,
    },
    { source: 'stripe', eventId: event.id },
  );
  return true;
}

export async function processStripeEvent(event: StripeEvent): Promise<WebhookResult> {
  if (event.livemode === true && !config.stripe.allowLive) {
    throw new HttpError(400, 'live_mode_refused', 'Live-mode events are not accepted by this build');
  }
  const duplicate: WebhookResult = { received: true, duplicate: true, handled: false };
  if (await maybeOne("SELECT 1 AS ok FROM x1991.webhook_events WHERE provider = 'stripe' AND event_id = $1", [event.id])) {
    return duplicate;
  }

  const object = event.data.object;
  let fetched: ProviderSubscription | null = null;
  if (event.type === 'checkout.session.completed' && object.mode === 'subscription' && typeof object.subscription === 'string') {
    // The session does not carry price/quantity; read the subscription (outside the transaction).
    fetched = await getStripe().retrieveSubscription(object.subscription);
  }

  return tx(async () => {
    if (!(await claimWebhookEvent('stripe', event.id, event.type))) return duplicate;

    let handled = false;
    switch (event.type) {
      case 'checkout.session.completed': {
        if (!fetched) break;
        const customer = idOf(object.customer);
        let orgId = await orgIdByCustomer(customer);
        const metadata = (object.metadata ?? {}) as Record<string, unknown>;
        const referenced = typeof metadata.org_id === 'string' ? metadata.org_id : typeof object.client_reference_id === 'string' ? object.client_reference_id : null;
        if (!orgId && customer && referenced) {
          // Fallback only for an existing organisation that has no customer linked yet.
          const linked = await exec(
            `INSERT INTO x1991.billing_customers (org_id, provider, provider_customer_id, created_at)
             SELECT o.id, 'stripe', $2, $3 FROM x1991.organizations o WHERE o.id = $1 AND o.deleted_at IS NULL
             ON CONFLICT DO NOTHING`,
            [referenced, customer, Date.now()],
          );
          if (linked > 0) orgId = referenced;
        }
        if (orgId && idOf(fetched.customer) === customer) handled = await applySubscription(orgId, fetched, event, false);
        break;
      }
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted': {
        const sub = object as unknown as ProviderSubscription;
        const orgId = await orgIdByCustomer(idOf(sub.customer));
        if (orgId && typeof sub.id === 'string' && typeof sub.status === 'string') {
          handled = await applySubscription(orgId, sub, event, event.type === 'customer.subscription.deleted');
        }
        break;
      }
      default:
        break;
    }
    return { received: true, duplicate: false, handled } satisfies WebhookResult;
  });
}

export async function handleStripeWebhook(req: Request): Promise<WebhookResult> {
  const secret = config.stripe.webhookSecret;
  if (config.billingProvider !== 'stripe' || !secret) {
    throw new HttpError(503, 'billing_not_configured', 'Stripe webhooks are not configured on this server');
  }
  const raw = await readBody(req, 1024 * 1024);
  const event = verifyStripeWebhook(raw, req.headers.get('stripe-signature'), secret);
  return processStripeEvent(event);
}
