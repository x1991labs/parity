/**
 * Append-only audit log. This module only INSERTs and SELECTs; the single
 * DELETE path is the retention purge in retention.ts.
 */
import { z } from 'zod';
import type { AuditEntryDto, AuditResponse } from '../lib/api-types.ts';
import { requireOrg, requireProject, type AuthContext } from './access.ts';
import { requireCapability } from './entitlements.ts';
import { exec, jsonb, query } from './db.ts';
import { decodeCursor, encodeCursor, iso } from './http.ts';
import { newId } from './ids.ts';

export interface AuditInput {
  orgId?: string | null;
  projectId?: string | null;
  actor?: { userId?: string | null; email?: string | null; tokenId?: string | null };
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  /** Must never contain secrets, tokens or report payloads. */
  metadata?: Record<string, unknown>;
  ip?: string | null;
  at?: number;
}

/** Joins the caller's transaction when there is one. */
export async function recordAudit(entry: AuditInput): Promise<void> {
  await exec(
    `INSERT INTO parity.audit_log (id, org_id, project_id, actor_user_id, actor_email, actor_token_id, action,
                                   target_type, target_id, metadata, ip, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, $11, $12)`,
    [
      newId('aud'),
      entry.orgId ?? null,
      entry.projectId ?? null,
      entry.actor?.userId ?? null,
      entry.actor?.email ?? null,
      entry.actor?.tokenId ?? null,
      entry.action,
      entry.targetType ?? null,
      entry.targetId ?? null,
      jsonb(entry.metadata ?? {}),
      entry.ip ?? null,
      entry.at ?? Date.now(),
    ],
  );
}

interface AuditRow {
  seq: number;
  id: string;
  org_id: string | null;
  project_id: string | null;
  actor_user_id: string | null;
  actor_email: string | null;
  actor_token_id: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  metadata: Record<string, unknown> | null;
  ip: string | null;
  created_at: number;
}

function toDto(row: AuditRow): AuditEntryDto {
  const metadata = row.metadata ?? {};
  return {
    id: row.id,
    org_id: row.org_id,
    project_id: row.project_id,
    actor: { user_id: row.actor_user_id, email: row.actor_email, token_id: row.actor_token_id },
    action: row.action,
    target: { type: row.target_type, id: row.target_id },
    metadata,
    ip: row.ip,
    created_at: iso(row.created_at),
  };
}

const cursorSchema = z.number().int().positive();

export async function listAudit(
  scope: { orgId: string; projectId?: string },
  page: { cursor: string | null; limit: number },
): Promise<AuditResponse> {
  const before = decodeCursor(cursorSchema, page.cursor) ?? Number.MAX_SAFE_INTEGER;
  const rows = scope.projectId
    ? await query<AuditRow>(
        `SELECT * FROM parity.audit_log WHERE org_id = $1 AND project_id = $2 AND seq < $3
          ORDER BY seq DESC LIMIT $4`,
        [scope.orgId, scope.projectId, before, page.limit + 1],
      )
    : await query<AuditRow>(
        'SELECT * FROM parity.audit_log WHERE org_id = $1 AND seq < $2 ORDER BY seq DESC LIMIT $3',
        [scope.orgId, before, page.limit + 1],
      );
  const hasMore = rows.length > page.limit;
  const slice = rows.slice(0, page.limit);
  const last = slice[slice.length - 1];
  return {
    entries: slice.map(toDto),
    next_cursor: hasMore && last ? encodeCursor(last.seq) : null,
  };
}

/** Audit log of an organisation. Requires admin and the `audit_log` capability. */
export async function getOrgAudit(auth: AuthContext, orgRef: string, page: { cursor: string | null; limit: number }): Promise<AuditResponse> {
  const { org } = requireOrg(auth, orgRef, 'admin');
  requireCapability(org, 'audit_log');
  return listAudit({ orgId: org.id }, page);
}

export async function getProjectAudit(
  auth: AuthContext,
  orgRef: string,
  projectRef: string,
  page: { cursor: string | null; limit: number },
): Promise<AuditResponse> {
  const { org, project } = await requireProject(auth, orgRef, projectRef, 'admin');
  requireCapability(org, 'audit_log');
  return listAudit({ orgId: org.id, projectId: project.id }, page);
}

/** Shorthand for the acting user of an audit entry. */
export const actorOf = (auth: AuthContext): AuditInput['actor'] => ({ userId: auth.user.id, email: auth.user.email });
