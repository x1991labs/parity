/** Billing: shared customers / per-product subscriptions, Stripe adapter, webhooks, local provider. */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { billingStatus, getStripe, setStripeApiForTests, type BillingApi, type ProviderSubscription } from '../src/server/adapters/billing/index.ts';
import { assertKeyPermitted, createStripeApi, signStripePayload, verifyStripeWebhook } from '../src/server/adapters/billing/stripe.ts';
import { query } from '../src/server/db.ts';
import { config } from '../src/server/env.ts';
import { actor, auditActions, call, colleague, resetDb, setPlan, shutdown, workspace, type Actor } from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

const SECRET = 'whsec_test_secret';
const stripeEnv = () =>
  Object.assign(process.env, {
    BILLING_PROVIDER: 'stripe',
    STRIPE_SECRET_KEY: 'rk_test_abc',
    STRIPE_WEBHOOK_SECRET: SECRET,
    STRIPE_PRICE_PARITY_PRO: 'price_pro',
    STRIPE_PRICE_PARITY_TEAM: 'price_team',
  });

function fakeStripe() {
  const calls: { method: string; args: any }[] = [];
  const subscriptions = new Map<string, ProviderSubscription>();
  const api: BillingApi = {
    createCustomer: async (args) => (calls.push({ method: 'createCustomer', args }), { id: `cus_${args.orgId}` }),
    createCheckoutSession: async (args) => (calls.push({ method: 'createCheckoutSession', args }), { id: 'cs_1', url: 'https://checkout.stripe.test/cs_1' }),
    createPortalSession: async (args) => (calls.push({ method: 'createPortalSession', args }), { url: 'https://billing.stripe.test/portal' }),
    retrieveSubscription: async (id) => {
      calls.push({ method: 'retrieveSubscription', args: id });
      const sub = subscriptions.get(id);
      if (!sub) throw new Error('no such subscription');
      return sub;
    },
  };
  setStripeApiForTests(api);
  return { calls, subscriptions };
}

let eventCounter = 0;
function event(type: string, object: Record<string, unknown>, extra: Record<string, unknown> = {}) {
  return { id: `evt_${++eventCounter}_${Date.now()}`, type, created: Math.floor(Date.now() / 1000) + eventCounter, livemode: false, data: { object }, ...extra };
}
function deliver(evt: unknown, options: { signature?: string | null; timestamp?: number; secret?: string } = {}) {
  const raw = JSON.stringify(evt);
  const signature = options.signature === undefined ? signStripePayload(raw, options.secret ?? SECRET, options.timestamp) : options.signature;
  return call('POST', '/api/stripe/webhook', { raw, origin: null, headers: signature ? { 'stripe-signature': signature } : {} });
}
const sub = (id: string, customer: string, price: string, extra: Partial<ProviderSubscription> = {}): ProviderSubscription => ({
  id,
  status: 'active',
  customer,
  cancel_at_period_end: false,
  metadata: { product: 'parity' },
  items: { data: [{ quantity: 1, price: { id: price }, current_period_end: 1_900_000_000 }] },
  ...extra,
});
const planOfOrg = async (who: Actor) => (await call('GET', '/api/auth/me', { cookie: who.cookie })).body.org.plan;
const subRows = () => query<Record<string, unknown>>('SELECT org_id, product, plan, status, seats, provider, provider_subscription_id FROM x1991.subscriptions ORDER BY org_id, product');

describe('local billing provider (development substitute)', () => {
  test('is the default without Stripe keys; checkout changes the plan instantly with no network', async () => {
    const admin = await actor();
    expect(billingStatus()).toEqual({ provider: 'local', configured: true, reason: null });
    const before = await call('GET', `/api/orgs/${admin.orgId}/billing`, { cookie: admin.cookie });
    expect(before.body).toMatchObject({ provider: 'local', configured: true, dev_plan_switch: true, plan: 'free', seats_used: 1, has_customer: false });
    expect(before.body.plans.map((p: any) => [p.id, p.purchasable])).toEqual([['free', false], ['pro', true], ['team', true]]);
    const checkout = await call('POST', `/api/orgs/${admin.orgId}/billing/checkout`, { cookie: admin.cookie, body: { plan: 'pro', return_path: '/acme/settings/billing' } });
    expect(checkout.body).toEqual({ url: 'http://localhost:3000/acme/settings/billing?checkout=success' });
    expect(await planOfOrg(admin)).toBe('pro');
    expect(await subRows()).toEqual([{ org_id: admin.orgId, product: 'parity', plan: 'pro', status: 'active', seats: null, provider: 'local', provider_subscription_id: null }]);
    const portal = await call('POST', `/api/orgs/${admin.orgId}/billing/portal`, { cookie: admin.cookie });
    expect(portal.body).toEqual({ url: 'http://localhost:3000/' });
    expect(await auditActions(admin.orgId)).toContain('plan.change');
  });

  test('POST billing/dev-plan switches plans (admins only) and is audited with before/after', async () => {
    const admin = await actor();
    const member = await colleague(admin);
    const path = `/api/orgs/${admin.orgId}/billing/dev-plan`;
    const team = await call('POST', path, { cookie: admin.cookie, body: { plan: 'team', seats: 8 } });
    expect(team.body).toMatchObject({ plan: 'team', seats: 8, seats_used: 2, subscription_status: 'active' });
    expect((await call('POST', path, { cookie: member.cookie, body: { plan: 'free' } })).status).toBe(403);
    expect((await call('POST', path, { cookie: admin.cookie, body: { plan: 'enterprise' } })).status).toBe(400);
    const free = await call('POST', path, { cookie: admin.cookie, body: { plan: 'free' } });
    expect(free.body).toMatchObject({ plan: 'free', seats: null, subscription_status: null });
    const audit = await query<{ metadata: any }>("SELECT metadata FROM parity.audit_log WHERE action = 'plan.change' ORDER BY seq");
    expect(audit.map((a) => [a.metadata.before.plan, a.metadata.after.plan, a.metadata.source, a.metadata.product])).toEqual([['free', 'team', 'local', 'parity'], ['team', 'free', 'local', 'parity']]);
  });

  test('never available in production: local becomes none', () => {
    const env = process.env as Record<string, string | undefined>;
    env.NODE_ENV = 'production';
    try {
      expect(config.billingProvider).toBe('none');
      env.BILLING_PROVIDER = 'local';
      expect(config.billingProvider).toBe('none');
      expect(billingStatus()).toEqual({ provider: 'none', configured: false, reason: 'billing_disabled' });
    } finally {
      env.NODE_ENV = 'test';
    }
  });
});

describe('BILLING_PROVIDER=none', () => {
  test('reports configured:false; checkout and portal are 503; the dev switch does not exist', async () => {
    const admin = await actor();
    process.env.BILLING_PROVIDER = 'none';
    const billing = await call('GET', `/api/orgs/${admin.orgId}/billing`, { cookie: admin.cookie });
    expect(billing.body).toMatchObject({ provider: 'none', configured: false, reason: 'billing_disabled', dev_plan_switch: false });
    expect(billing.body.plans.every((p: any) => p.purchasable === false)).toBe(true);
    const checkout = await call('POST', `/api/orgs/${admin.orgId}/billing/checkout`, { cookie: admin.cookie, body: { plan: 'pro' } });
    expect(checkout.status).toBe(503);
    expect(checkout.body.error.code).toBe('billing_not_configured');
    expect((await call('POST', `/api/orgs/${admin.orgId}/billing/portal`, { cookie: admin.cookie })).status).toBe(503);
    expect((await call('POST', `/api/orgs/${admin.orgId}/billing/dev-plan`, { cookie: admin.cookie, body: { plan: 'team' } })).status).toBe(404);
    expect((await deliver(event('customer.subscription.updated', {}))).status).toBe(503);
    expect((await call('GET', '/api/auth/me', { cookie: admin.cookie })).body.features.billing).toEqual({ provider: 'none', configured: false });
  });
});

describe('Stripe: keys', () => {
  test('HARD RULE: anything but a test key is refused unless PARITY_ALLOW_LIVE_BILLING=1', async () => {
    for (const key of ['sk_live_abc', 'rk_live_abc', 'pk_test_abc', 'sk_abc', '']) expect(() => assertKeyPermitted(key), key).toThrow(/live keys are not permitted/);
    for (const key of ['sk_test_abc', 'rk_test_abc']) expect(() => assertKeyPermitted(key)).not.toThrow();
    expect(() => createStripeApi('sk_live_abc')).toThrow(/live keys are not permitted/);

    const admin = await actor();
    stripeEnv();
    process.env.STRIPE_SECRET_KEY = 'sk_live_realmoney';
    expect(billingStatus()).toEqual({ provider: 'stripe', configured: false, reason: 'live_keys_not_permitted' });
    expect(() => getStripe()).toThrow(/live keys are not permitted/);
    const billing = await call('GET', `/api/orgs/${admin.orgId}/billing`, { cookie: admin.cookie });
    expect(billing.body).toMatchObject({ configured: false, reason: 'live_keys_not_permitted' });
    const checkout = await call('POST', `/api/orgs/${admin.orgId}/billing/checkout`, { cookie: admin.cookie, body: { plan: 'pro' } });
    expect(checkout.status).toBe(503);
    expect(checkout.body.error).toMatchObject({ code: 'billing_not_configured', reason: 'live_keys_not_permitted' });
    expect(JSON.stringify(checkout.body)).not.toContain('realmoney');

    process.env.PARITY_ALLOW_LIVE_BILLING = '1';
    expect(billingStatus().configured).toBe(true);
    expect(() => assertKeyPermitted('sk_live_abc')).not.toThrow();
  });

  test('missing key or prices → missing_configuration', () => {
    process.env.BILLING_PROVIDER = 'stripe';
    expect(billingStatus()).toEqual({ provider: 'stripe', configured: false, reason: 'missing_configuration' });
    process.env.STRIPE_SECRET_KEY = 'sk_test_x';
    expect(billingStatus().reason).toBe('missing_configuration');
    process.env.STRIPE_PRICE_PARITY_PRO = 'price_pro';
    expect(billingStatus()).toEqual({ provider: 'stripe', configured: true, reason: null });
    delete process.env.BILLING_PROVIDER;
    expect(config.billingProvider).toBe('stripe'); // implied by STRIPE_SECRET_KEY
  });

  test('REST client: form-encoded requests with version, idempotency key and product metadata (injected fetch)', async () => {
    const requests: { url: string; init: RequestInit }[] = [];
    const api = createStripeApi('rk_test_abc', async (url, init) => {
      requests.push({ url, init });
      return new Response(JSON.stringify({ id: 'obj_1', url: 'https://checkout.stripe.test/x' }), { status: 200 });
    });
    await api.createCustomer({ email: 'a@x.example', name: 'Acme', orgId: 'org_1' });
    await api.createCheckoutSession({ customer: 'cus_1', price: 'price_team', quantity: 4, successUrl: 'https://app/s', cancelUrl: 'https://app/c', orgId: 'org_1', product: 'parity' });
    await api.retrieveSubscription('sub/1');
    const headers = (i: number) => requests[i]!.init.headers as Record<string, string>;
    const form = (i: number) => Object.fromEntries(new URLSearchParams(requests[i]!.init.body as string));
    expect(requests.map((r) => `${r.init.method} ${r.url}`)).toEqual([
      'POST https://api.stripe.com/v1/customers',
      'POST https://api.stripe.com/v1/checkout/sessions',
      'GET https://api.stripe.com/v1/subscriptions/sub%2F1',
    ]);
    expect(headers(0)).toMatchObject({ Authorization: 'Bearer rk_test_abc', 'Stripe-Version': '2026-11-18.endive', 'Idempotency-Key': 'x1991-customer-org_1', 'Content-Type': 'application/x-www-form-urlencoded' });
    expect(form(0)).toEqual({ email: 'a@x.example', name: 'Acme', 'metadata[org_id]': 'org_1' });
    const session = form(1);
    expect(session).toMatchObject({
      mode: 'subscription',
      customer: 'cus_1',
      'line_items[0][price]': 'price_team',
      'line_items[0][quantity]': '4',
      client_reference_id: 'org_1',
      'metadata[org_id]': 'org_1',
      'metadata[product]': 'parity',
      'subscription_data[metadata][org_id]': 'org_1',
      'subscription_data[metadata][product]': 'parity',
    });
    expect(session.integration_identifier).toMatch(/^parity_checkout_[a-z]{8}$/);
    expect(Object.keys(session).some((k) => k.startsWith('payment_method_types'))).toBe(false);

    const failing = createStripeApi('sk_test_secretvalue', async () => new Response(JSON.stringify({ error: { type: 'invalid_request_error', message: 'No such price sk_test_secretvalue' } }), { status: 400 }));
    await expect(failing.createPortalSession({ customer: 'cus_1', returnUrl: 'https://app' })).rejects.toMatchObject({ status: 502, code: 'billing_unavailable', message: 'The billing provider rejected the request' });
    const down = createStripeApi('sk_test_x', async () => { throw new Error('ECONNREFUSED'); });
    await expect(down.retrieveSubscription('sub_1')).rejects.toMatchObject({ status: 502 });
  });
});

describe('Stripe: checkout and portal', () => {
  test('one customer per organisation; checkout carries seats and metadata; portal needs a customer', async () => {
    const admin = await actor();
    await colleague(admin);
    await colleague(admin);
    stripeEnv();
    const stripe = fakeStripe();
    const base = `/api/orgs/${admin.orgId}/billing`;
    expect((await call('POST', `${base}/portal`, { cookie: admin.cookie })).body.error.code).toBe('no_customer');
    const res = await call('POST', `${base}/checkout`, { cookie: admin.cookie, body: { plan: 'team', return_path: '/acme/billing?tab=plan' } });
    expect(res.body).toEqual({ url: 'https://checkout.stripe.test/cs_1' });
    // The plan does NOT change until the webhook says so.
    expect(await planOfOrg(admin)).toBe('free');
    expect(stripe.calls.map((c) => c.method)).toEqual(['createCustomer', 'createCheckoutSession']);
    expect(stripe.calls[1]!.args).toEqual({
      customer: `cus_${admin.orgId}`,
      price: 'price_team',
      quantity: 3,
      successUrl: 'http://localhost:3000/acme/billing?tab=plan&checkout=success',
      cancelUrl: 'http://localhost:3000/acme/billing?tab=plan&checkout=cancelled',
      orgId: admin.orgId,
      product: 'parity',
    });
    expect(await query('SELECT org_id, provider, provider_customer_id FROM x1991.billing_customers')).toEqual([{ org_id: admin.orgId, provider: 'stripe', provider_customer_id: `cus_${admin.orgId}` }]);
    // A second checkout reuses the customer.
    await call('POST', `${base}/checkout`, { cookie: admin.cookie, body: { plan: 'pro' } });
    expect(stripe.calls.filter((c) => c.method === 'createCustomer')).toHaveLength(1);
    expect((await call('POST', `${base}/checkout`, { cookie: admin.cookie, body: { plan: 'team', seats: 2 } })).status).toBe(400);
    for (const return_path of ['https://evil.example', '//evil.example', '/ok\\evil']) {
      expect((await call('POST', `${base}/checkout`, { cookie: admin.cookie, body: { plan: 'pro', return_path } })).status, return_path).toBe(400);
    }
    expect((await call('POST', `${base}/portal`, { cookie: admin.cookie, body: { return_path: '/acme' } })).body).toEqual({ url: 'https://billing.stripe.test/portal' });
    expect((await call('GET', base, { cookie: admin.cookie })).body).toMatchObject({ provider: 'stripe', configured: true, has_customer: true, dev_plan_switch: false });
    expect((await call('POST', `${base}/dev-plan`, { cookie: admin.cookie, body: { plan: 'team' } })).status).toBe(404);
  });
});

describe('Stripe: webhook signature', () => {
  beforeEach(stripeEnv);
  const evt = () => event('customer.subscription.updated', sub('sub_x', 'cus_unknown', 'price_pro') as never);

  test('valid → 200', async () => {
    fakeStripe();
    const res = await deliver(evt());
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ received: true, duplicate: false, handled: false });
  });

  test('tampered body, wrong secret, missing or malformed header → 400 invalid_signature', async () => {
    const e = evt();
    const raw = JSON.stringify(e);
    const good = signStripePayload(raw, SECRET);
    const tampered = await call('POST', '/api/stripe/webhook', { raw: raw.replace('price_pro', 'price_team'), origin: null, headers: { 'stripe-signature': good } });
    expect(tampered.status).toBe(400);
    expect(tampered.body.error.code).toBe('invalid_signature');
    expect((await deliver(e, { secret: 'whsec_other' })).status).toBe(400);
    expect((await deliver(e, { signature: null })).status).toBe(400);
    expect((await deliver(e, { signature: 't=abc,v1=zz' })).status).toBe(400);
    expect((await deliver(e, { signature: `t=${Math.floor(Date.now() / 1000)},v0=${'a'.repeat(64)}` })).status).toBe(400);
    expect(await query('SELECT 1 FROM x1991.webhook_events')).toHaveLength(0);
  });

  test('stale or future timestamps are rejected even with a valid signature (tolerance 5 minutes)', async () => {
    const now = Math.floor(Date.now() / 1000);
    const stale = await deliver(evt(), { timestamp: now - 301 });
    expect(stale.status).toBe(400);
    expect(stale.body.error.message).toMatch(/tolerance/);
    expect((await deliver(evt(), { timestamp: now + 400 })).status).toBe(400);
    expect((await deliver(evt(), { timestamp: now - 200 })).status).toBe(200);
    const raw = Buffer.from('{"id":"evt_1","type":"x","created":1,"data":{"object":{}}}');
    expect(verifyStripeWebhook(raw, signStripePayload(raw.toString(), SECRET, 1000), SECRET, 1000_000).id).toBe('evt_1');
    expect(() => verifyStripeWebhook(raw, signStripePayload(raw.toString(), SECRET, 1000), SECRET, 1_301_001)).toThrow(/tolerance/);
    // Several v1 signatures (secret rotation): any valid one is accepted.
    const [t, v1] = signStripePayload(raw.toString(), SECRET, 1000).split(',');
    expect(verifyStripeWebhook(raw, `${t},v1=${'0'.repeat(64)},${v1}`, SECRET, 1000_000).type).toBe('x');
  });

  test('replay of the same event is acknowledged and applied once', async () => {
    const admin = await actor();
    fakeStripe();
    await query("INSERT INTO x1991.billing_customers (org_id, provider, provider_customer_id, created_at) VALUES ($1, 'stripe', 'cus_r', 1)", [admin.orgId]);
    const e = event('customer.subscription.created', sub('sub_r', 'cus_r', 'price_pro') as never);
    const first = await deliver(e);
    expect(first.body).toEqual({ received: true, duplicate: false, handled: true });
    const replays = await Promise.all([deliver(e), deliver(e), deliver(e)]);
    for (const r of replays) expect(r.body).toEqual({ received: true, duplicate: true, handled: false });
    expect(await query("SELECT 1 FROM parity.audit_log WHERE action = 'plan.change'")).toHaveLength(1);
    expect(await query("SELECT 1 FROM x1991.webhook_events WHERE provider = 'stripe'")).toHaveLength(1);
  });

  test('live-mode events are refused; oversized and non-event bodies are rejected', async () => {
    const live = await deliver(event('customer.subscription.updated', {}, { livemode: true }));
    expect(live.status).toBe(400);
    expect(live.body.error.code).toBe('live_mode_refused');
    const raw = JSON.stringify({ hello: 'world' });
    expect((await call('POST', '/api/stripe/webhook', { raw, origin: null, headers: { 'stripe-signature': signStripePayload(raw, SECRET) } })).status).toBe(400);
    const big = JSON.stringify({ pad: 'x'.repeat(1_100_000) });
    expect((await call('POST', '/api/stripe/webhook', { raw: big, origin: null, headers: { 'stripe-signature': signStripePayload(big, SECRET) } })).status).toBe(413);
  });
});

describe('Stripe: subscription lifecycle', () => {
  async function subscribed() {
    const admin = await actor();
    stripeEnv();
    const stripe = fakeStripe();
    await call('POST', `/api/orgs/${admin.orgId}/billing/checkout`, { cookie: admin.cookie, body: { plan: 'team', seats: 5 } });
    const customer = `cus_${admin.orgId}`;
    return { admin, stripe, customer };
  }

  test('checkout.session.completed → plan from the subscription price, seats from quantity', async () => {
    const { admin, stripe, customer } = await subscribed();
    stripe.subscriptions.set('sub_1', sub('sub_1', customer, 'price_team', { items: { data: [{ quantity: 5, price: { id: 'price_team' }, current_period_end: 1_900_000_000 }] } }));
    const res = await deliver(event('checkout.session.completed', { mode: 'subscription', subscription: 'sub_1', customer, client_reference_id: admin.orgId, metadata: { org_id: admin.orgId, product: 'parity' } }));
    expect(res.body.handled).toBe(true);
    const billing = await call('GET', `/api/orgs/${admin.orgId}/billing`, { cookie: admin.cookie });
    expect(billing.body).toMatchObject({ plan: 'team', seats: 5, subscription_status: 'active', current_period_end: '2030-03-17T17:46:40.000Z', cancel_at_period_end: false });
    expect(await subRows()).toEqual([{ org_id: admin.orgId, product: 'parity', plan: 'team', status: 'active', seats: 5, provider: 'stripe', provider_subscription_id: 'sub_1' }]);
    // A second checkout while subscribed is refused.
    expect((await call('POST', `/api/orgs/${admin.orgId}/billing/checkout`, { cookie: admin.cookie, body: { plan: 'pro' } })).body.error.code).toBe('already_subscribed');
  });

  test('updated → plan change; cancel at period end; deleted → free', async () => {
    const { admin, customer } = await subscribed();
    await deliver(event('customer.subscription.created', sub('sub_1', customer, 'price_team', { items: { data: [{ quantity: 5, price: { id: 'price_team' } }] } }) as never));
    expect(await planOfOrg(admin)).toBe('team');
    await deliver(event('customer.subscription.updated', sub('sub_1', customer, 'price_pro', { cancel_at_period_end: true }) as never));
    const billing = await call('GET', `/api/orgs/${admin.orgId}/billing`, { cookie: admin.cookie });
    expect(billing.body).toMatchObject({ plan: 'pro', seats: null, cancel_at_period_end: true });
    await deliver(event('customer.subscription.deleted', sub('sub_1', customer, 'price_pro', { status: 'canceled' }) as never));
    expect(await planOfOrg(admin)).toBe('free');
    expect((await subRows())[0]).toMatchObject({ plan: 'free', status: 'canceled', provider_subscription_id: null });
    const changes = await query<{ metadata: any }>("SELECT metadata FROM parity.audit_log WHERE action = 'plan.change' ORDER BY seq");
    expect(changes.map((c) => c.metadata.after.plan)).toEqual(['team', 'pro', 'free']);
    expect(changes[0]!.metadata).toMatchObject({ source: 'stripe', provider_event: expect.stringMatching(/^evt_/) });
  });

  test('unpaid / incomplete statuses do not grant a plan; past_due keeps it', async () => {
    const { admin, customer } = await subscribed();
    await deliver(event('customer.subscription.created', sub('sub_1', customer, 'price_pro', { status: 'incomplete' }) as never));
    expect(await planOfOrg(admin)).toBe('free');
    await deliver(event('customer.subscription.updated', sub('sub_1', customer, 'price_pro', { status: 'active' }) as never));
    expect(await planOfOrg(admin)).toBe('pro');
    await deliver(event('customer.subscription.updated', sub('sub_1', customer, 'price_pro', { status: 'past_due' }) as never));
    expect(await planOfOrg(admin)).toBe('pro');
    await deliver(event('customer.subscription.updated', sub('sub_1', customer, 'price_pro', { status: 'unpaid' }) as never));
    expect(await planOfOrg(admin)).toBe('free');
  });

  test('out-of-order delivery: an older event never overwrites newer state', async () => {
    const { admin, customer } = await subscribed();
    const now = Math.floor(Date.now() / 1000);
    await deliver(event('customer.subscription.updated', sub('sub_1', customer, 'price_team') as never, { created: now + 100 }));
    const stale = await deliver(event('customer.subscription.updated', sub('sub_1', customer, 'price_pro') as never, { created: now + 50 }));
    expect(stale.body).toMatchObject({ duplicate: false, handled: false });
    expect(await planOfOrg(admin)).toBe('team');
  });

  test('an unknown customer, an unmapped price and a stale other subscription are ignored', async () => {
    const { admin, customer } = await subscribed();
    await deliver(event('customer.subscription.created', sub('sub_1', customer, 'price_pro') as never));
    expect((await deliver(event('customer.subscription.created', sub('sub_9', 'cus_somebody_else', 'price_team') as never))).body.handled).toBe(false);
    expect((await deliver(event('customer.subscription.updated', sub('sub_1', customer, 'price_unknown') as never))).body.handled).toBe(false);
    expect((await deliver(event('customer.subscription.deleted', sub('sub_old', customer, 'price_pro', { status: 'canceled' }) as never))).body.handled).toBe(false);
    expect(await planOfOrg(admin)).toBe('pro');
  });

  test('a checkout session cannot attach a paid subscription to somebody else\'s organisation', async () => {
    const victim = await actor();
    stripeEnv();
    const stripe = fakeStripe();
    await call('POST', `/api/orgs/${victim.orgId}/billing/checkout`, { cookie: victim.cookie, body: { plan: 'pro' } });
    // An attacker's own customer, referencing the victim's organisation id.
    stripe.subscriptions.set('sub_evil', sub('sub_evil', 'cus_attacker', 'price_team'));
    const res = await deliver(event('checkout.session.completed', { mode: 'subscription', subscription: 'sub_evil', customer: 'cus_attacker', client_reference_id: victim.orgId, metadata: { org_id: victim.orgId } }));
    expect(res.body.handled).toBe(false);
    expect(await planOfOrg(victim)).toBe('free');
    expect(await query("SELECT provider_customer_id FROM x1991.billing_customers WHERE org_id = $1", [victim.orgId])).toEqual([{ provider_customer_id: `cus_${victim.orgId}` }]);
  });
});

describe('shared billing infrastructure, per-product subscriptions', () => {
  test('subscriptions are keyed by (organisation, product): another product does not affect Parity, and vice versa', async () => {
    const { admin } = await workspace('pro');
    // Another x1991 product has its own subscription for the same organisation.
    await query(
      `INSERT INTO x1991.subscriptions (org_id, product, plan, status, seats, created_at, updated_at) VALUES ($1, 'ledger', 'enterprise', 'active', 50, 1, 1)`,
      [admin.orgId],
    );
    expect(await planOfOrg(admin)).toBe('pro');
    await setPlan(admin.orgId, 'team', 3);
    expect(await subRows()).toEqual([
      { org_id: admin.orgId, product: 'ledger', plan: 'enterprise', status: 'active', seats: 50, provider: null, provider_subscription_id: null },
      { org_id: admin.orgId, product: 'parity', plan: 'team', status: 'active', seats: 3, provider: 'local', provider_subscription_id: null },
    ]);
    await expect(
      query(`INSERT INTO x1991.subscriptions (org_id, product, plan, created_at, updated_at) VALUES ($1, 'parity', 'pro', 1, 1)`, [admin.orgId]),
    ).rejects.toMatchObject({ code: '23505' });
  });

  test("another product's Stripe subscription on the shared customer never changes the Parity plan", async () => {
    const admin = await actor();
    stripeEnv();
    fakeStripe();
    await call('POST', `/api/orgs/${admin.orgId}/billing/checkout`, { cookie: admin.cookie, body: { plan: 'pro' } });
    const customer = `cus_${admin.orgId}`;
    await deliver(event('customer.subscription.created', sub('sub_parity', customer, 'price_pro') as never));
    expect(await planOfOrg(admin)).toBe('pro');
    // Same customer, other product: created with a price Parity does not know, then cancelled.
    const foreign = (status: string) => sub('sub_ledger', customer, 'price_ledger_basic', { status, metadata: { product: 'ledger' } });
    expect((await deliver(event('customer.subscription.created', foreign('active') as never))).body.handled).toBe(false);
    expect((await deliver(event('customer.subscription.deleted', foreign('canceled') as never))).body.handled).toBe(false);
    // Even if it used a Parity price by mistake, the metadata decides.
    expect((await deliver(event('customer.subscription.updated', sub('sub_ledger', customer, 'price_team', { metadata: { product: 'ledger' } }) as never))).body.handled).toBe(false);
    expect(await planOfOrg(admin)).toBe('pro');
    expect((await subRows()).filter((r) => r.product === 'parity')).toHaveLength(1);
  });

  test('one billing customer per organisation and provider', async () => {
    const admin = await actor();
    await query("INSERT INTO x1991.billing_customers (org_id, provider, provider_customer_id, created_at) VALUES ($1, 'stripe', 'cus_a', 1)", [admin.orgId]);
    await expect(query("INSERT INTO x1991.billing_customers (org_id, provider, provider_customer_id, created_at) VALUES ($1, 'stripe', 'cus_b', 1)", [admin.orgId])).rejects.toMatchObject({ code: '23505' });
    const other = await actor();
    await expect(query("INSERT INTO x1991.billing_customers (org_id, provider, provider_customer_id, created_at) VALUES ($1, 'stripe', 'cus_a', 1)", [other.orgId])).rejects.toMatchObject({ code: '23505' });
  });
});
