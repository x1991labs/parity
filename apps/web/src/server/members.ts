/**
 * People and product-specific permissions.
 *
 * Membership and invitations are Clerk's: there is no add / invite / remove
 * endpoint here. What Parity owns is the *Parity role* of a person:
 *
 *   default   org:admin → admin, anything else → member
 *   override  parity.member_roles (org_id, user_id, role) — set by an org
 *             admin, e.g. to make someone a read-only viewer in Parity without
 *             touching Clerk or any other x1991 product.
 */
import { z } from 'zod';
import type { MemberDto, MembersResponse, OrgDto, Role } from '../lib/api-types.ts';
import { effectiveRole, requireOrg, type AuthContext, type OrgRow } from './access.ts';
import { actorOf, recordAudit } from './audit.ts';
import { seatsUsed } from './billing.ts';
import { exec, jsonb, maybeOne, query, tx } from './db.ts';
import { canReview, defaultRoleFor, entitlementsFor, planOf, requireCapability } from './entitlements.ts';
import { HttpError, notFound } from './errors.ts';
import { iso, parse } from './http.ts';
import { loadOrg } from './platform.ts';
import { policySchema } from './schemas.ts';

// ---- organisation -----------------------------------------------------------

export function orgDto(org: OrgRow, role: Role): OrgDto {
  return {
    id: org.id,
    slug: org.slug,
    name: org.name,
    role,
    plan: planOf(org),
    subscription_status: org.subscription_status,
    seats: org.seats,
    entitlements: entitlementsFor(org),
    can_review: canReview(org, role),
    default_policy: org.default_policy,
  };
}

export function getOrg(auth: AuthContext, orgRef: string): OrgDto {
  const { org, role } = requireOrg(auth, orgRef);
  return orgDto(org, role);
}

const updateSchema = z.object({ default_policy: policySchema.nullable() });

/** Parity settings of the organisation. Name and slug are edited in Clerk. */
export async function updateOrgSettings(auth: AuthContext, orgRef: string, body: unknown, ip: string | null = null): Promise<OrgDto> {
  const { org, role } = requireOrg(auth, orgRef, 'admin');
  const input = parse(updateSchema, body);
  if (input.default_policy !== null) requireCapability(org, 'org_default_policy');
  await tx(async () => {
    await exec(
      `INSERT INTO parity.org_settings (org_id, default_policy, updated_at) VALUES ($1, $2::jsonb, $3)
       ON CONFLICT (org_id) DO UPDATE SET default_policy = EXCLUDED.default_policy, updated_at = EXCLUDED.updated_at`,
      [org.id, input.default_policy === null ? null : jsonb(input.default_policy), Date.now()],
    );
    await recordAudit({
      orgId: org.id,
      actor: actorOf(auth),
      action: 'org.update',
      targetType: 'org',
      targetId: org.id,
      metadata: { before: { default_policy: org.default_policy }, after: { default_policy: input.default_policy } },
      ip,
    });
  });
  return orgDto((await loadOrg(org.id)) ?? org, role);
}

// ---- members ----------------------------------------------------------------

interface MemberRow {
  user_id: string;
  email: string;
  name: string;
  provider_role: string;
  override_role: string | null;
  created_at: number;
}

function memberDto(row: MemberRow): MemberDto {
  return {
    user_id: row.user_id,
    email: row.email,
    name: row.name,
    provider_role: row.provider_role,
    default_role: defaultRoleFor(row.provider_role),
    role: effectiveRole(row.provider_role, row.override_role),
    overridden: row.override_role !== null,
    first_seen_at: iso(row.created_at),
  };
}

const MEMBER_SELECT = `SELECT m.user_id, u.email, u.name, m.role AS provider_role, r.role AS override_role, m.created_at
    FROM x1991.memberships m
    JOIN x1991.users u ON u.id = m.user_id
    LEFT JOIN parity.member_roles r ON r.org_id = m.org_id AND r.user_id = m.user_id`;

/**
 * Members known to Parity (people who have signed in with this organisation
 * active, or who arrived through a Clerk webhook) with their effective role.
 */
export async function listMembers(auth: AuthContext, orgRef: string): Promise<MembersResponse> {
  const { org } = requireOrg(auth, orgRef);
  const rows = await query<MemberRow>(`${MEMBER_SELECT} WHERE m.org_id = $1 ORDER BY lower(u.name), lower(u.email), m.user_id LIMIT 1000`, [org.id]);
  return { members: rows.map(memberDto), seats: org.seats, seats_used: await seatsUsed(org.id) };
}

const roleSchema = z.object({ role: z.enum(['admin', 'member', 'viewer']) });

async function member(orgId: string, userId: string): Promise<MemberRow> {
  // Scoped by organisation: a user id from another organisation never resolves.
  const row = await maybeOne<MemberRow>(`${MEMBER_SELECT} WHERE m.org_id = $1 AND m.user_id = $2`, [orgId, userId]);
  if (!row) throw notFound();
  return row;
}

async function changeRole(auth: AuthContext, orgRef: string, userId: string, next: Role | null, ip: string | null): Promise<MemberDto> {
  const { org } = requireOrg(auth, orgRef, 'admin');
  requireCapability(org, 'team_members');
  if (userId === auth.user.id) {
    // Keeps at least one admin: the person making the change.
    throw new HttpError(409, 'cannot_change_own_role', 'You cannot change your own Parity role');
  }
  return tx(async () => {
    const before = await member(org.id, userId);
    if (next === null) {
      await exec('DELETE FROM parity.member_roles WHERE org_id = $1 AND user_id = $2', [org.id, userId]);
    } else {
      await exec(
        `INSERT INTO parity.member_roles (org_id, user_id, role, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (org_id, user_id) DO UPDATE SET role = EXCLUDED.role, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [org.id, userId, next, auth.user.id, Date.now()],
      );
    }
    const after = { ...before, override_role: next };
    if (before.override_role !== next) {
      await recordAudit({
        orgId: org.id,
        actor: actorOf(auth),
        action: next === null ? 'member.role_reset' : 'member.role_set',
        targetType: 'user',
        targetId: userId,
        metadata: {
          before: { role: memberDto(before).role, overridden: before.override_role !== null },
          after: { role: memberDto(after).role, overridden: next !== null },
        },
        ip,
      });
    }
    return memberDto(after);
  });
}

export async function setMemberRole(auth: AuthContext, orgRef: string, userId: string, body: unknown, ip: string | null = null): Promise<MemberDto> {
  return changeRole(auth, orgRef, userId, parse(roleSchema, body).role, ip);
}

export function resetMemberRole(auth: AuthContext, orgRef: string, userId: string, ip: string | null = null): Promise<MemberDto> {
  return changeRole(auth, orgRef, userId, null, ip);
}
