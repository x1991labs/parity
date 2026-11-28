/** `GET /api/auth/me`: who is signed in, the active organisation, and what the UI may show. */
import type { DevIdentitiesResponse, MeResponse } from '../lib/api-types.ts';
import { authenticate, authFromSession, type AuthContext } from './access.ts';
import { billingStatus } from './adapters/billing/index.ts';
import {
  DEV_IDENTITIES,
  devSessionCookie,
  sessionFromDevData,
  signDevSession,
  type DevSessionData,
} from './adapters/identity/local.ts';
import { z } from 'zod';
import { query } from './db.ts';
import { config } from './env.ts';
import { notFound } from './errors.ts';
import { json, parse } from './http.ts';
import { orgDto } from './members.ts';

function features(): MeResponse['features'] {
  const billing = billingStatus();
  const analytics = config.analytics;
  return {
    billing: { provider: billing.provider, configured: billing.configured },
    // The PostHog project key is a public, write-only key; safe for the browser.
    analytics: analytics.provider === 'posthog' && analytics.posthogKey ? { provider: 'posthog', key: analytics.posthogKey, host: analytics.posthogHost } : null,
    dev_identities: config.authMode === 'local',
  };
}

export function meResponse(auth: AuthContext | null): MeResponse {
  return {
    user: auth?.user ?? null,
    auth_mode: config.authMode,
    org: auth?.org && auth.role ? orgDto(auth.org, auth.role) : null,
    features: features(),
  };
}

export async function getMe(req: Request): Promise<MeResponse> {
  return meResponse(await authenticate(req));
}

// ---- local development identities ---------------------------------------------

/** Every /api/dev/* endpoint is 404 unless the local identity provider is active. */
function assertLocalMode(): void {
  if (config.authMode !== 'local' || config.isStrictProduction) throw notFound();
}

const id = (prefix: string) => z.string().regex(new RegExp(`^${prefix}_[A-Za-z0-9_]{1,60}$`), `must look like ${prefix}_…`);
const sessionSchema = z.object({
  /** A seeded identity key (`admin`, `member`, `viewer`, `outsider`) or any fake `user_…` id. */
  user: z.union([z.enum(['admin', 'member', 'viewer', 'outsider']), id('user')]),
  email: z.string().trim().max(200).optional(),
  name: z.string().trim().max(100).optional(),
  /** Fake `org_…` id; null = signed in without an active organisation. Defaults to the seeded identity's organisation. */
  org: z.union([id('org'), z.null()]).optional(),
  org_slug: z.string().trim().regex(/^[a-z0-9][a-z0-9-]{0,60}$/).optional(),
  org_name: z.string().trim().min(1).max(100).optional(),
  /** Clerk-style role in the organisation. */
  role: z.enum(['org:admin', 'org:member']).optional(),
});

export function devSessionData(body: unknown): DevSessionData {
  const input = parse(sessionSchema, body);
  const seeded = DEV_IDENTITIES.find((i) => i.key === input.user || i.user.id === input.user);
  const userId = seeded?.user.id ?? input.user;
  const user = {
    id: userId,
    email: input.email ?? seeded?.user.email ?? `${userId.replace(/^user_/, '').replace(/_/g, '.')}@dev.example`,
    name: input.name ?? seeded?.user.name ?? userId,
  };
  let org: DevSessionData['org'] = null;
  if (input.org === undefined && seeded) org = seeded.org;
  else if (typeof input.org === 'string') {
    const known = DEV_IDENTITIES.find((i) => i.org.id === input.org)?.org;
    const slug = input.org_slug ?? known?.slug ?? input.org.replace(/^org_/, '').replace(/_/g, '-').toLowerCase();
    org = { id: input.org, slug, name: input.org_name ?? known?.name ?? slug };
  }
  return { user, org, role: input.role ?? seeded?.role ?? 'org:member', iat: Date.now() };
}

export async function createDevSession(req: Request, body: unknown): Promise<Response> {
  assertLocalMode();
  const data = devSessionData(body);
  const auth = await authFromSession(sessionFromDevData(data), 'local');
  const secure = new URL(req.url).protocol === 'https:';
  return json(meResponse(auth), 200, { 'Set-Cookie': devSessionCookie(signDevSession(data), secure) });
}

export function clearDevSession(req: Request): Response {
  assertLocalMode();
  return json({ ok: true }, 200, { 'Set-Cookie': devSessionCookie(null, new URL(req.url).protocol === 'https:') });
}

export async function listDevIdentities(): Promise<DevIdentitiesResponse> {
  assertLocalMode();
  const seeded = new Set((await query<{ id: string }>("SELECT id FROM x1991.organizations WHERE id LIKE 'org_dev_%' AND deleted_at IS NULL")).map((r) => r.id));
  return {
    identities: DEV_IDENTITIES.map((i) => ({
      key: i.key,
      user: i.user,
      org: i.org,
      provider_role: i.role,
      parity_role: i.parity_role ?? (i.role === 'org:admin' ? 'admin' : 'member'),
      seeded: seeded.has(i.org.id),
    })),
  };
}
