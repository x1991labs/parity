/**
 * Project tokens: scoped CI credentials (`pty_…`).
 * Only the sha256 and a short display prefix are stored; lookup is by hash,
 * so comparison time does not depend on the secret.
 */
import { z } from 'zod';
import type { CreateTokenResponse, TokenDto, TokensResponse } from '../lib/api-types.ts';
import { requireProject, type AuthContext, type OrgRow, type ProjectRow } from './access.ts';
import { actorOf, recordAudit } from './audit.ts';
import { randomToken, sha256Hex } from './crypto.ts';
import { exec, maybeOne, query, tx } from './db.ts';
import { notFound } from './errors.ts';
import { iso, isoOrNull, parse } from './http.ts';
import { newId } from './ids.ts';
import { loadOrg } from './platform.ts';
import { assertTokenQuota, isQuotaError, recordQuotaRefusal } from './quotas.ts';

export const TOKEN_PREFIX = 'pty_';

interface TokenRow {
  id: string;
  project_id: string;
  name: string;
  prefix: string;
  scope: string;
  created_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
}

const COLUMNS = 'id, project_id, name, prefix, scope, created_at, last_used_at, revoked_at';

function dto(row: TokenRow): TokenDto {
  return {
    id: row.id,
    name: row.name,
    prefix: row.prefix,
    scope: 'ingest',
    created_at: iso(row.created_at),
    last_used_at: isoOrNull(row.last_used_at),
    revoked_at: isoOrNull(row.revoked_at),
  };
}

export async function listTokens(auth: AuthContext, orgRef: string, projectRef: string): Promise<TokensResponse> {
  const { project } = await requireProject(auth, orgRef, projectRef, 'admin');
  const rows = await query<TokenRow>(
    `SELECT ${COLUMNS} FROM parity.project_tokens WHERE project_id = $1 ORDER BY created_at DESC, id`,
    [project.id],
  );
  return { tokens: rows.map(dto) };
}

const createSchema = z.object({ name: z.string().trim().min(1).max(80) });

export async function createToken(auth: AuthContext, orgRef: string, projectRef: string, body: unknown, ip: string | null = null): Promise<CreateTokenResponse> {
  const { project, org } = await requireProject(auth, orgRef, projectRef, 'admin');
  const input = parse(createSchema, body);
  const secret = `${TOKEN_PREFIX}${randomToken(32)}`;
  const row: TokenRow = {
    id: newId('tok'),
    project_id: project.id,
    name: input.name,
    prefix: secret.slice(0, 8),
    scope: 'ingest',
    created_at: Date.now(),
    last_used_at: null,
    revoked_at: null,
  };
  const insert = () => tx(async () => {
    // Lock the project so two concurrent creates cannot both take the last slot of the quota.
    await query('SELECT id FROM parity.projects WHERE id = $1 FOR UPDATE', [project.id]);
    await assertTokenQuota(org, project.id);
    await exec(
      `INSERT INTO parity.project_tokens (id, project_id, name, token_hash, prefix, scope, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [row.id, row.project_id, row.name, sha256Hex(secret), row.prefix, row.scope, auth.user.id, row.created_at],
    );
    await recordAudit({
      orgId: org.id,
      projectId: project.id,
      actor: actorOf(auth),
      action: 'token.create',
      targetType: 'token',
      targetId: row.id,
      metadata: { name: row.name, prefix: row.prefix, scope: row.scope },
      ip,
    });
  });
  try {
    await insert();
  } catch (err) {
    if (isQuotaError(err)) await recordQuotaRefusal(err, { orgId: org.id, projectId: project.id, actor: actorOf(auth), ip });
    throw err;
  }
  return { token: dto(row), secret };
}

export async function revokeToken(auth: AuthContext, orgRef: string, projectRef: string, tokenId: string, ip: string | null = null): Promise<TokenDto> {
  const { project, org } = await requireProject(auth, orgRef, projectRef, 'admin');
  return tx(async () => {
    // Scoped by project id: a token id from another project never resolves.
    const row = await maybeOne<TokenRow>(
      `SELECT ${COLUMNS} FROM parity.project_tokens WHERE project_id = $1 AND id = $2 FOR UPDATE`,
      [project.id, tokenId],
    );
    if (!row) throw notFound();
    if (row.revoked_at === null) {
      row.revoked_at = Date.now();
      await exec('UPDATE parity.project_tokens SET revoked_at = $1 WHERE id = $2', [row.revoked_at, row.id]);
      await recordAudit({
        orgId: org.id,
        projectId: project.id,
        actor: actorOf(auth),
        action: 'token.revoke',
        targetType: 'token',
        targetId: row.id,
        metadata: { name: row.name, prefix: row.prefix },
        ip,
      });
    }
    return dto(row);
  });
}

export interface TokenAuth {
  tokenId: string;
  project: ProjectRow;
  org: OrgRow;
}

/**
 * Resolves a bearer token to its project. Returns null for unknown or revoked
 * tokens and for deleted organisations. The project comes from the token row
 * and nowhere else, so a token can only ever act on its own project.
 */
export async function authenticateToken(secret: string | null): Promise<TokenAuth | null> {
  if (!secret || !secret.startsWith(TOKEN_PREFIX) || secret.length > 128) return null;
  const row = await maybeOne<{ id: string; last_used_at: number | null; project: ProjectRow }>(
    `SELECT t.id, t.last_used_at, to_jsonb(p) AS project
       FROM parity.project_tokens t JOIN parity.projects p ON p.id = t.project_id
      WHERE t.token_hash = $1 AND t.revoked_at IS NULL AND t.scope = 'ingest'`,
    [sha256Hex(secret)],
  );
  if (!row) return null;
  const org = await loadOrg(row.project.org_id);
  if (!org) return null;
  const now = Date.now();
  // At most one write per token per minute.
  if (row.last_used_at === null || now - row.last_used_at > 60_000) {
    await exec('UPDATE parity.project_tokens SET last_used_at = $1 WHERE id = $2', [now, row.id]);
  }
  return { tokenId: row.id, project: row.project, org };
}
