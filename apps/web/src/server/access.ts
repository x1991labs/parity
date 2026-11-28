/**
 * Tenant boundary. Every user-facing read or write resolves its resource
 * through one of these functions.
 *
 * A Parity workspace IS a Clerk organisation, and a request may only touch
 * the caller's ACTIVE organisation: the `:org` in the URL must name it (by id
 * or slug), and every project / run lookup is additionally filtered by that
 * organisation's id in SQL. A resource the caller cannot see is
 * indistinguishable from one that does not exist: both are 404.
 */
import type { ComparisonConfig, PolicyResult } from '@x1991/parity-report';
import type { AuthMode, PolicySettings, ProjectEnvironments, Role, RunCoverage, UserDto } from '../lib/api-types.ts';
import { getIdentityProvider, type IdentitySession } from './adapters/identity/index.ts';
import { maybeOne } from './db.ts';
import { defaultRoleFor } from './entitlements.ts';
import { config } from './env.ts';
import { forbidden, notFound, organizationRequired, unauthorized } from './errors.ts';
import { syncSession, type OrgRow } from './platform.ts';

export type { OrgRow } from './platform.ts';

export const ROLE_RANK: Record<Role, number> = { viewer: 0, member: 1, admin: 2 };
const ROLES = Object.keys(ROLE_RANK);

/** Who is calling. Built from the identity port; domain functions take this. */
export interface AuthContext {
  mode: AuthMode;
  user: UserDto;
  /** The caller's active organisation (with its Parity plan), or null. */
  org: OrgRow | null;
  /** Clerk-style role in that organisation. */
  providerRole: string | null;
  /** Effective Parity role: the override in parity.member_roles, else the default mapping. */
  role: Role | null;
}

export function effectiveRole(providerRole: string | null, override: string | null): Role {
  if (override && ROLES.includes(override)) return override as Role;
  return defaultRoleFor(providerRole);
}

/** Session → AuthContext (mirrors the user / organisation on first sight). */
export async function authFromSession(session: IdentitySession, mode: AuthMode = config.authMode): Promise<AuthContext> {
  const state = await syncSession(session, { mode });
  return {
    mode,
    user: state.user,
    org: state.org,
    providerRole: state.providerRole,
    role: state.org ? effectiveRole(state.providerRole, state.roleOverride) : null,
  };
}

export async function authenticate(req: Request): Promise<AuthContext | null> {
  const session = await getIdentityProvider().authenticate(req);
  return session ? authFromSession(session) : null;
}

export async function requireAuth(req: Request): Promise<AuthContext> {
  const auth = await authenticate(req);
  if (!auth) throw unauthorized();
  return auth;
}

// ---- rows -------------------------------------------------------------------

export interface ProjectRow {
  id: string;
  org_id: string;
  name: string;
  slug: string;
  repository_url: string | null;
  description: string;
  environments: ProjectEnvironments;
  policy: PolicySettings;
  retention_days: number | null;
  created_at: number;
  updated_at: number;
}

export interface RunRow {
  id: string;
  project_id: string;
  report_run_id: string;
  body_hash: string;
  verdict: string;
  exit_code: number;
  total: number;
  unchanged: number;
  changed: number;
  errors: number;
  inconclusive: number;
  skipped: number;
  differences: number;
  requests: number;
  seed: string;
  baseline_url: string;
  baseline_revision: string;
  candidate_url: string;
  candidate_revision: string;
  pull_request: number | null;
  repository: string | null;
  ref: string | null;
  workflow_run_url: string | null;
  config_fingerprint: string;
  tool_version: string;
  started_at: number;
  finished_at: number | null;
  duration_ms: number;
  cancelled: boolean;
  dry_run: boolean;
  policy: PolicyResult;
  comparison: ComparisonConfig;
  token_id: string | null;
  artifact_prefix: string;
  chunk_count: number;
  artifact_bytes: number;
  data_key_id: string;
  created_at: number;
  /** Organisation of the project, denormalised for usage accounting. */
  org_id: string | null;
  /** Scenario rows stored for this run (counted by the server, unlike `total`). */
  scenario_rows: number;
  coverage: RunCoverage | null;
}

export interface OrgAccess {
  org: OrgRow;
  role: Role;
}
export interface ProjectAccess extends OrgAccess {
  project: ProjectRow;
}
export interface RunAccess extends ProjectAccess {
  run: RunRow;
}

// ---- guards -----------------------------------------------------------------

/**
 * `orgRef` (from the URL) must be the caller's active organisation, by id or
 * slug. No active organisation → 409 `organization_required`; any other
 * organisation → 404, whether or not it exists.
 */
export function requireOrg(auth: AuthContext, orgRef: string, minRole: Role = 'viewer'): OrgAccess {
  if (!auth.org || !auth.role) throw organizationRequired();
  if (orgRef !== auth.org.id && orgRef !== auth.org.slug) throw notFound();
  if (ROLE_RANK[auth.role] < ROLE_RANK[minRole]) throw forbidden();
  return { org: auth.org, role: auth.role };
}

/** `projectRef` is a project id or a slug, resolved only inside the active organisation. */
export async function requireProject(auth: AuthContext, orgRef: string, projectRef: string, minRole: Role = 'viewer'): Promise<ProjectAccess> {
  // Existence is checked before the role, with the viewer floor, so "not yours" is 404 and "not allowed" is 403.
  const access = requireOrg(auth, orgRef);
  const row = await maybeOne<{ project: ProjectRow }>(
    `SELECT to_jsonb(p) AS project FROM parity.projects p
      WHERE p.org_id = $1 AND (p.id = $2 OR p.slug = $2)
      ORDER BY (p.id = $2) DESC LIMIT 1`,
    [access.org.id, projectRef],
  );
  if (!row) throw notFound();
  if (ROLE_RANK[access.role] < ROLE_RANK[minRole]) throw forbidden();
  return { ...access, project: row.project };
}

export async function requireRun(auth: AuthContext, orgRef: string, runId: string, minRole: Role = 'viewer'): Promise<RunAccess> {
  const access = requireOrg(auth, orgRef);
  const row = await maybeOne<{ run: RunRow; project: ProjectRow }>(
    `SELECT to_jsonb(r) AS run, to_jsonb(p) AS project
       FROM parity.runs r JOIN parity.projects p ON p.id = r.project_id
      WHERE p.org_id = $1 AND r.id = $2`,
    [access.org.id, runId],
  );
  if (!row) throw notFound();
  if (ROLE_RANK[access.role] < ROLE_RANK[minRole]) throw forbidden();
  return { ...access, run: row.run, project: row.project };
}
