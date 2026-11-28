/**
 * The four release gates — public registration, uploads, managed execution,
 * live billing — are independent: each has its own variable, each defaults to
 * the safe value, and toggling one changes nothing about the other three.
 */
import { afterAll, beforeEach, describe, expect, test } from 'vitest';
import { setClerkBackendForTests, type ClerkBackend } from '../src/server/adapters/identity/index.ts';
import { assertKeyPermitted } from '../src/server/adapters/billing/stripe.ts';
import { applyClerkEvent } from '../src/server/clerk-webhook.ts';
import { query } from '../src/server/db.ts';
import { config } from '../src/server/env.ts';
import { GATES, GATE_VARIABLES, registrationAllowed, resolveGates, signUpRedirect, type Gate, type GateEnv } from '../src/server/gates.ts';
import { assertIngestEnabled } from '../src/server/quotas.ts';
import { reserveUsage } from '../src/server/usage-ledger.ts';
import { actor, call, ingest, makeReport, resetDb, setPlan, shutdown, unique, workspace } from './helpers.ts';

beforeEach(resetDb);
afterAll(shutdown);

const PRODUCTION: GateEnv = { NODE_ENV: 'production' };
const DEVELOPMENT: GateEnv = { NODE_ENV: 'development' };
const ALL_SHUT = { publicRegistration: false, uploads: false, managedExecution: false, liveBilling: false };

describe('defaults', () => {
  test('a production deployment starts with every gate shut', () => {
    expect(resolveGates(PRODUCTION)).toEqual(ALL_SHUT);
  });

  test('development: registration and uploads are open, managed execution and live billing are not', () => {
    expect(resolveGates(DEVELOPMENT)).toEqual({ publicRegistration: true, uploads: true, managedExecution: false, liveBilling: false });
    expect(resolveGates({})).toEqual({ publicRegistration: true, uploads: true, managedExecution: false, liveBilling: false });
    // The loopback-only local preview is a production build with development rules.
    expect(resolveGates({ NODE_ENV: 'production', PARITY_LOCAL_PREVIEW: '1' })).toMatchObject({ publicRegistration: true, uploads: true, managedExecution: false, liveBilling: false });
  });

  test('only the exact value 1 opens a gate; anything else that was set closes it, in every environment', () => {
    for (const gate of GATES) {
      for (const base of [PRODUCTION, DEVELOPMENT]) {
        for (const value of ['true', 'yes', 'on', '0', 'TRUE', '11', ' 0 ']) {
          expect(resolveGates({ ...base, [GATE_VARIABLES[gate]]: value })[gate], `${gate}=${value}`).toBe(false);
        }
        expect(resolveGates({ ...base, [GATE_VARIABLES[gate]]: '1' })[gate]).toBe(true);
      }
    }
  });
});

describe('independence', () => {
  test.each(GATES.map((gate) => [gate] as [Gate]))('opening %s in production opens nothing else', (gate) => {
    const gates = resolveGates({ ...PRODUCTION, [GATE_VARIABLES[gate]]: '1' });
    expect(gates).toEqual({ ...ALL_SHUT, [gate]: true });
  });

  test.each(GATES.map((gate) => [gate] as [Gate]))('closing %s with everything else open closes nothing else', (gate) => {
    const allOpen = Object.fromEntries(GATES.map((g) => [GATE_VARIABLES[g], '1']));
    for (const base of [PRODUCTION, DEVELOPMENT]) {
      const gates = resolveGates({ ...base, ...allOpen, [GATE_VARIABLES[gate]]: '0' });
      expect(gates).toEqual({ publicRegistration: true, uploads: true, managedExecution: true, liveBilling: true, [gate]: false });
    }
  });

  test('every combination of the four variables yields exactly that combination of gates', () => {
    for (let mask = 0; mask < 16; mask++) {
      const env: GateEnv = { ...PRODUCTION };
      const expected: Record<string, boolean> = {};
      GATES.forEach((gate, i) => {
        const open = (mask & (1 << i)) !== 0;
        if (open) env[GATE_VARIABLES[gate]] = '1';
        expected[gate] = open;
      });
      expect(resolveGates(env), `mask ${mask}`).toEqual(expected);
    }
  });

  test('the ingestion kill switch belongs to the uploads gate only', () => {
    const allOpen = Object.fromEntries(GATES.map((g) => [GATE_VARIABLES[g], '1']));
    expect(resolveGates({ ...PRODUCTION, ...allOpen, PARITY_INGEST_DISABLED: '1' })).toEqual({ publicRegistration: true, uploads: false, managedExecution: true, liveBilling: true });
  });

  test('no gate is read from another gate’s variable, a billing provider, a plan or an identity setting', () => {
    const noise: GateEnv = { BILLING_PROVIDER: 'stripe', STRIPE_SECRET_KEY: 'sk_live_x', PARITY_AUTH: 'clerk', CLERK_SECRET_KEY: 'sk_live_y', PARITY_SITE_ONLY: '1', PARITY_REGISTRATION_ALLOWLIST: '@example.com' };
    expect(resolveGates({ ...PRODUCTION, ...noise })).toEqual(ALL_SHUT);
  });
});

describe('each gate is what the server enforces', () => {
  const env = process.env as Record<string, string | undefined>;

  test('uploads: the ingest endpoint answers 503 when the gate is shut, and nothing else changes', async () => {
    const { token, admin } = await workspace('pro');
    expect((await ingest(token.secret, makeReport())).status).toBe(201);
    env.PARITY_UPLOADS = '0';
    const refused = await ingest(token.secret, makeReport());
    expect(refused.status).toBe(503);
    expect(refused.body.error.code).toBe('ingest_disabled');
    // The workspace still reads, and the other gates did not move.
    expect((await call('GET', `/api/orgs/${admin.orgId}/projects`, { cookie: admin.cookie })).status).toBe(200);
    expect(config.gates).toEqual({ publicRegistration: true, uploads: false, managedExecution: false, liveBilling: false });
    env.PARITY_UPLOADS = '1';
    expect((await ingest(token.secret, makeReport())).status).toBe(201);
  });

  test('uploads: shut by default in production, opened by its own variable only', () => {
    env.NODE_ENV = 'production';
    try {
      expect(() => assertIngestEnabled()).toThrow(/switched off/);
      env.PARITY_MANAGED_EXECUTION = '1';
      env.PARITY_PUBLIC_REGISTRATION = '1';
      env.PARITY_ALLOW_LIVE_BILLING = '1';
      expect(() => assertIngestEnabled()).toThrow(/switched off/);
      env.PARITY_UPLOADS = '1';
      expect(() => assertIngestEnabled()).not.toThrow();
    } finally {
      env.NODE_ENV = 'test';
    }
  });

  test('managed execution: a reservation is refused while the gate is shut, whatever the other gates say', async () => {
    const admin = await actor();
    await setPlan(admin.orgId, 'pro');
    env.PARITY_UPLOADS = '1';
    env.PARITY_PUBLIC_REGISTRATION = '1';
    env.PARITY_ALLOW_LIVE_BILLING = '1';
    const shut = await reserveUsage({ orgId: admin.orgId, product: 'parity', meter: 'runner_second', subjectId: unique('run_'), maxUnits: 10 });
    expect(shut).toMatchObject({ ok: false, reason: 'managed_execution_disabled' });
    for (const name of ['PARITY_UPLOADS', 'PARITY_PUBLIC_REGISTRATION', 'PARITY_ALLOW_LIVE_BILLING']) delete env[name];
    env.PARITY_MANAGED_EXECUTION = '1';
    const open = await reserveUsage({ orgId: admin.orgId, product: 'parity', meter: 'runner_second', subjectId: unique('run_'), maxUnits: 10 });
    expect(open.ok).toBe(true);
  });

  test('live billing: a live Stripe key is refused unless its own gate is open', () => {
    env.PARITY_UPLOADS = '1';
    env.PARITY_PUBLIC_REGISTRATION = '1';
    env.PARITY_MANAGED_EXECUTION = '1';
    expect(() => assertKeyPermitted('sk_live_abc')).toThrow();
    expect(() => assertKeyPermitted('sk_test_abc')).not.toThrow();
    env.PARITY_ALLOW_LIVE_BILLING = '1';
    expect(() => assertKeyPermitted('sk_live_abc')).not.toThrow();
  });

  describe('public registration (Clerk mode)', () => {
    function clerk(userId: string, email: string) {
      const backend: ClerkBackend = {
        auth: async () => ({ userId, orgId: 'org_gate', orgSlug: 'gate', orgRole: 'org:admin' }),
        getUser: async () => ({ email, name: 'New Person' }),
        getOrganization: async () => ({ name: 'Gate', slug: 'gate' }),
      };
      env.PARITY_AUTH = 'clerk';
      setClerkBackendForTests(backend);
    }
    const known = async (id: string) => (await query('SELECT 1 FROM x1991.users WHERE id = $1', [id])).length === 1;

    test('closed: a person never seen before is refused and nothing is stored about them', async () => {
      clerk('user_new', 'new@elsewhere.example');
      env.PARITY_PUBLIC_REGISTRATION = '0';
      const me = await call('GET', '/api/auth/me');
      expect(me.status).toBe(403);
      expect(me.body.error.code).toBe('registration_closed');
      expect(await known('user_new')).toBe(false);
      expect((await query("SELECT 1 FROM x1991.organizations WHERE id = 'org_gate'")).length).toBe(0);
      // Opening every OTHER gate does not let them in.
      env.PARITY_UPLOADS = '1';
      env.PARITY_MANAGED_EXECUTION = '1';
      env.PARITY_ALLOW_LIVE_BILLING = '1';
      expect((await call('GET', '/api/auth/me')).status).toBe(403);
    });

    test('closed: someone who registered while it was open keeps their access', async () => {
      clerk('user_early', 'early@elsewhere.example');
      expect((await call('GET', '/api/auth/me')).status).toBe(200);
      env.PARITY_PUBLIC_REGISTRATION = '0';
      const me = await call('GET', '/api/auth/me');
      expect(me.status).toBe(200);
      expect(me.body.user.id).toBe('user_early');
    });

    test('closed: the allowlist admits an address or a domain', async () => {
      env.PARITY_PUBLIC_REGISTRATION = '0';
      env.PARITY_REGISTRATION_ALLOWLIST = 'owner@x1991labs.com, @testers.example';
      clerk('user_owner', 'Owner@x1991labs.com');
      expect((await call('GET', '/api/auth/me')).status).toBe(200);
      clerk('user_tester', 'ana@testers.example');
      expect((await call('GET', '/api/auth/me')).status).toBe(200);
      clerk('user_other', 'ana@nottesters.example');
      expect((await call('GET', '/api/auth/me')).status).toBe(403);
    });

    test('closed: the Clerk webhook does not create a mirror row for an unknown person', async () => {
      env.PARITY_PUBLIC_REGISTRATION = '0';
      const created = (id: string, email: string) => ({ type: 'user.created', data: { id, first_name: 'W', email_addresses: [{ id: 'e1', email_address: email }], primary_email_address_id: 'e1' } });
      await applyClerkEvent(created('user_hook', 'hook@elsewhere.example'), unique('msg_'));
      expect(await known('user_hook')).toBe(false);
      env.PARITY_PUBLIC_REGISTRATION = '1';
      await applyClerkEvent(created('user_hook', 'hook@elsewhere.example'), unique('msg_'));
      expect(await known('user_hook')).toBe(true);
    });

    test('the sign-up page is not served while registration is closed', () => {
      expect(signUpRedirect('/sign-up', PRODUCTION)).toBe('/sign-in');
      expect(signUpRedirect('/sign-up/verify', PRODUCTION)).toBe('/sign-in');
      expect(signUpRedirect('/sign-in', PRODUCTION)).toBeNull();
      expect(signUpRedirect('/sign-upx', PRODUCTION)).toBeNull();
      expect(signUpRedirect('/sign-up', { ...PRODUCTION, PARITY_PUBLIC_REGISTRATION: '1' })).toBeNull();
      // The other three gates do not open the page.
      expect(signUpRedirect('/sign-up', { ...PRODUCTION, PARITY_UPLOADS: '1', PARITY_MANAGED_EXECUTION: '1', PARITY_ALLOW_LIVE_BILLING: '1' })).toBe('/sign-in');
    });

    test('allowlist parsing', () => {
      const closed = { ...PRODUCTION, PARITY_REGISTRATION_ALLOWLIST: 'a@b.example,@c.example' };
      expect(registrationAllowed('a@b.example', closed)).toBe(true);
      expect(registrationAllowed('x@c.example', closed)).toBe(true);
      expect(registrationAllowed('x@evil-c.example', closed)).toBe(false);
      expect(registrationAllowed('', closed)).toBe(false);
      expect(registrationAllowed('anyone@anywhere.example', PRODUCTION)).toBe(false);
      expect(registrationAllowed('anyone@anywhere.example', { ...PRODUCTION, PARITY_PUBLIC_REGISTRATION: '1' })).toBe(true);
    });
  });
});
