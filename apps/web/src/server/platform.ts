/**
 * The shared `x1991` platform mirror: organisations, users and memberships as
 * last seen from the identity provider, plus webhook idempotency. Every x1991
 * product reuses these tables; nothing product-specific belongs here.
 *
 * Rows are created lazily from sessions (race-safe upserts) and kept fresh by
 * the Clerk webhook. Clerk remains the source of truth.
 */
import type { PolicySettings } from '../lib/api-types.ts';
import type { IdentitySession } from './adapters/identity/types.ts';
import { exec, maybeOne } from './db.ts';
import { PRODUCT } from './env.ts';
import { HttpError } from './errors.ts';
import { registrationAllowed } from './gates.ts';

export interface OrgRow {
  id: string;
  slug: string;
  name: string;
  /** Parity plan from x1991.subscriptions (product = 'parity'); 'free' when there is none. */
  plan: string;
  subscription_status: string | null;
  seats: number | null;
  current_period_end: number | null;
  cancel_at_period_end: boolean;
  default_policy: PolicySettings | null;
}

export interface UserRow {
  id: string;
  email: string;
  name: string;
}

const ORG_SELECT = `SELECT o.id, o.slug, o.name, COALESCE(s.plan, 'free') AS plan, s.status AS subscription_status, s.seats,
         s.current_period_end, COALESCE(s.cancel_at_period_end, false) AS cancel_at_period_end, st.default_policy
    FROM x1991.organizations o
    LEFT JOIN x1991.subscriptions s ON s.org_id = o.id AND s.product = '${PRODUCT}'
    LEFT JOIN parity.org_settings st ON st.org_id = o.id`;

/** Live (not soft-deleted) organisation with its Parity plan. */
export function loadOrg(orgId: string, options: { lock?: boolean } = {}): Promise<OrgRow | undefined> {
  return maybeOne<OrgRow>(`${ORG_SELECT} WHERE o.id = $1 AND o.deleted_at IS NULL${options.lock ? ' FOR UPDATE OF o' : ''}`, [orgId]);
}

export const registrationClosed = (): HttpError =>
  new HttpError(403, 'registration_closed', 'Registration is not open yet. Access is by invitation for now.');

// ---- mirror writes (all idempotent) -----------------------------------------

export async function upsertUser(user: UserRow, options: { overwrite: boolean }, now = Date.now()): Promise<void> {
  await exec(
    `INSERT INTO x1991.users (id, email, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (id) DO ${
       options.overwrite
         ? `UPDATE SET email = EXCLUDED.email, name = EXCLUDED.name, updated_at = EXCLUDED.updated_at
            WHERE x1991.users.email <> EXCLUDED.email OR x1991.users.name <> EXCLUDED.name`
         : 'NOTHING'
     }`,
    [user.id, user.email.slice(0, 320), user.name.slice(0, 200), now],
  );
}

export async function upsertOrganization(
  org: { id: string; slug: string | null; name: string },
  options: { overwrite: boolean },
  now = Date.now(),
): Promise<void> {
  const slug = (org.slug || org.id).slice(0, 200);
  await exec(
    `INSERT INTO x1991.organizations (id, slug, name, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (id) DO ${
       options.overwrite
         ? `UPDATE SET slug = EXCLUDED.slug, name = EXCLUDED.name, updated_at = EXCLUDED.updated_at
            WHERE x1991.organizations.slug <> EXCLUDED.slug OR x1991.organizations.name <> EXCLUDED.name`
         : 'NOTHING'
     }`,
    [org.id, slug, (org.name || slug).slice(0, 200), now],
  );
}

export async function upsertMembership(orgId: string, userId: string, role: string, now = Date.now()): Promise<void> {
  await exec(
    `INSERT INTO x1991.memberships (org_id, user_id, role, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)
     ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_at = EXCLUDED.updated_at
     WHERE x1991.memberships.role <> EXCLUDED.role`,
    [orgId, userId, role.slice(0, 100), now],
  );
}

// ---- session → mirror --------------------------------------------------------

export interface SessionState {
  user: UserRow;
  org: OrgRow | null;
  /** Clerk-style role in the active organisation. */
  providerRole: string | null;
  /** Parity role override from parity.member_roles, if any. */
  roleOverride: string | null;
}

interface Snapshot {
  user: UserRow | null;
  org_slug: string | null;
  org_deleted: boolean | null;
  membership_role: string | null;
  role_override: string | null;
}

/**
 * Makes sure the caller and their active organisation exist in the mirror and
 * returns them. The common case is ONE read; writes happen only the first time
 * something is seen or when the slug/role changed. Concurrent first requests
 * are safe: every write is an upsert.
 */
export async function syncSession(session: IdentitySession, options: { mode?: 'clerk' | 'local' } = {}): Promise<SessionState> {
  const orgId = session.org?.id ?? null;
  const snap = await maybeOne<Snapshot>(
    `SELECT (SELECT jsonb_build_object('id', u.id, 'email', u.email, 'name', u.name) FROM x1991.users u WHERE u.id = $1) AS "user",
            (SELECT o.slug FROM x1991.organizations o WHERE o.id = $2) AS org_slug,
            (SELECT o.deleted_at IS NOT NULL FROM x1991.organizations o WHERE o.id = $2) AS org_deleted,
            (SELECT m.role FROM x1991.memberships m WHERE m.org_id = $2 AND m.user_id = $1) AS membership_role,
            (SELECT r.role FROM parity.member_roles r WHERE r.org_id = $2 AND r.user_id = $1) AS role_override`,
    [session.userId, orgId],
  );
  let user = snap?.user ?? null;
  if (!user) {
    const profile = await session.loadUser();
    // The public-registration gate: while it is shut, a person the mirror has never seen is
    // not admitted (and nothing is stored about them) unless the allowlist names them.
    // Development identities are not public registration and are never refused here.
    if (options.mode === 'clerk' && !registrationAllowed(profile.email)) throw registrationClosed();
    user = { id: session.userId, email: profile.email, name: profile.name };
    await upsertUser(user, { overwrite: false });
  }
  if (!session.org || !orgId) return { user, org: null, providerRole: null, roleOverride: null };

  // An organisation Clerk has deleted stays deleted; a stale session cannot revive it.
  if (snap?.org_deleted === true) return { user, org: null, providerRole: null, roleOverride: null };
  if (snap?.org_slug === null || snap?.org_slug === undefined) {
    const profile = await session.loadOrg();
    await upsertOrganization({ id: orgId, slug: session.org.slug ?? profile.slug, name: profile.name }, { overwrite: false });
  } else if (session.org.slug && session.org.slug !== snap.org_slug) {
    await exec('UPDATE x1991.organizations SET slug = $1, updated_at = $2 WHERE id = $3', [session.org.slug.slice(0, 200), Date.now(), orgId]);
  }
  if (snap?.membership_role !== session.org.role) await upsertMembership(orgId, session.userId, session.org.role);

  const org = (await loadOrg(orgId)) ?? null;
  return { user, org, providerRole: org ? session.org.role : null, roleOverride: org ? (snap?.role_override ?? null) : null };
}

// ---- webhook idempotency -----------------------------------------------------

/**
 * Claims a webhook delivery. Call inside the transaction that applies it: a
 * concurrent delivery of the same event blocks on the row until commit and
 * then gets `false`; if the handler throws, the claim rolls back and the
 * provider's retry is processed.
 */
export async function claimWebhookEvent(provider: string, eventId: string, type: string): Promise<boolean> {
  const inserted = await exec(
    `INSERT INTO x1991.webhook_events (provider, event_id, type, received_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (provider, event_id) DO NOTHING`,
    [provider, eventId.slice(0, 255), type.slice(0, 100), Date.now()],
  );
  return inserted > 0;
}
