/** Projects (org-scoped). */
import { z } from 'zod';
import type {
  ProjectDto,
  ProjectListItem,
  ProjectsResponse,
} from '../lib/api-types.ts';
import { requireOrg, requireProject, type AuthContext, type OrgRow, type ProjectRow, type RunRow } from './access.ts';
import { capture } from './adapters/analytics/index.ts';
import { drainBlobPurgeQueue, enqueueRunsBlobPurge } from './artifacts.ts';
import { actorOf, recordAudit } from './audit.ts';
import { background } from './background.ts';
import { loadOrg } from './platform.ts';
import { exec, jsonb, isUniqueViolation, maybeOne, one, query, tx, type Param } from './db.ts';
import { can, effectiveRetentionDays, limitsFor, planRequired, requireCapability } from './entitlements.ts';
import { badRequest, conflict, notFound } from './errors.ts';
import { iso, parse } from './http.ts';
import { newId, slugify } from './ids.ts';
import { UNREVIEWED_COUNT_SQL } from './reviews.ts';
import { runSummary } from './runs.ts';
import {
  DEFAULT_ENVIRONMENTS,
  DEFAULT_POLICY,
  environmentsSchema,
  httpUrl,
  policySchema,
} from './schemas.ts';

const projectFields = {
  name: z.string().trim().min(1).max(100),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .regex(/^[a-z0-9](?:[a-z0-9-]{0,46}[a-z0-9])?$/, 'must be lowercase letters, digits and dashes'),
  repository_url: httpUrl.nullable(),
  description: z.string().max(2000),
  environments: environmentsSchema,
  policy: policySchema.partial(),
  retention_days: z.number().int().min(1).max(3650).nullable(),
};
const createSchema = z.object(projectFields).partial().required({ name: true });
const updateSchema = z.object(projectFields).partial();

export function projectDto(project: ProjectRow, org: OrgRow): ProjectDto {
  return {
    id: project.id,
    org_id: project.org_id,
    name: project.name,
    slug: project.slug,
    repository_url: project.repository_url,
    description: project.description,
    environments: { ...DEFAULT_ENVIRONMENTS, ...project.environments },
    policy: { ...DEFAULT_POLICY, ...project.policy },
    retention_days: project.retention_days,
    effective_retention_days: effectiveRetentionDays(org, project.retention_days),
    created_at: iso(project.created_at),
    updated_at: iso(project.updated_at),
  };
}

function checkRetention(org: OrgRow, days: number | null | undefined): void {
  if (days === null || days === undefined) return;
  requireCapability(org, 'configurable_retention');
  const max = limitsFor(org).max_retention_days;
  if (days > max) throw badRequest(`retention_days cannot exceed ${max} on this plan`);
}

interface ListRow {
  project: ProjectRow;
  run_count: number;
  latest: RunRow | null;
  unreviewed: number | null;
}

/** Projects with run count, latest run and its unreviewed-difference count, in one query. */
async function listItems(org: OrgRow, filter: string, params: Param[]): Promise<ProjectListItem[]> {
  const rows = await query<ListRow>(
    `SELECT to_jsonb(p) AS project,
            (SELECT COUNT(*)::int FROM parity.runs c WHERE c.project_id = p.id) AS run_count,
            CASE WHEN l.id IS NULL THEN NULL ELSE to_jsonb(l) END AS latest,
            CASE WHEN l.id IS NULL THEN 0 ELSE ${UNREVIEWED_COUNT_SQL('l')} END AS unreviewed
       FROM parity.projects p
       LEFT JOIN LATERAL (
         SELECT * FROM parity.runs r WHERE r.project_id = p.id ORDER BY r.started_at DESC, r.id DESC LIMIT 1
       ) l ON true
      WHERE ${filter}
      ORDER BY lower(p.name), p.id`,
    params,
  );
  return rows.map((row) => ({
    ...projectDto(row.project, org),
    run_count: row.run_count,
    latest_run: row.latest ? runSummary(row.latest) : null,
    unreviewed_changes: row.unreviewed ?? 0,
  }));
}

export async function listProjects(auth: AuthContext, orgRef: string): Promise<ProjectsResponse> {
  const { org } = requireOrg(auth, orgRef);
  return { projects: await listItems(org, 'p.org_id = $1', [org.id]) };
}

/** `projectRef` is a project id or a slug within the organisation. */
export async function getProject(auth: AuthContext, orgRef: string, projectRef: string): Promise<ProjectListItem> {
  const { org, project } = await requireProject(auth, orgRef, projectRef);
  const [item] = await listItems(org, 'p.org_id = $1 AND p.id = $2', [org.id, project.id]);
  if (!item) throw notFound();
  return item;
}

async function freeSlug(orgId: string, base: string): Promise<string> {
  const root = slugify(base);
  const taken = new Set(
    (await query<{ slug: string }>('SELECT slug FROM parity.projects WHERE org_id = $1', [orgId])).map((r) => r.slug),
  );
  for (let i = 1; i < 50; i++) {
    const candidate = i === 1 ? root : `${root.slice(0, 44)}-${i}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${root.slice(0, 31)}-${newId('prj').slice(4)}`;
}

const slugTaken = () => conflict('slug_taken', 'A project with this slug already exists');

async function insertOrUpdate<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (isUniqueViolation(err, 'projects_org_slug_key')) throw slugTaken();
    throw err;
  }
}

export async function createProject(auth: AuthContext, orgRef: string, body: unknown, ip: string | null = null): Promise<ProjectDto> {
  const access = requireOrg(auth, orgRef, 'admin');
  const input = parse(createSchema, body);

  const created = await insertOrUpdate(() =>
    tx(async () => {
      // Lock the organisation so two concurrent creates cannot both pass the plan limit.
      const org = await loadOrg(access.org.id, { lock: true });
      if (!org) throw notFound();
      checkRetention(org, input.retention_days);
      const max = limitsFor(org).max_projects;
      const existing = (await one<{ n: number }>('SELECT COUNT(*)::int AS n FROM parity.projects WHERE org_id = $1', [org.id])).n;
      if (max !== null && existing >= max) {
        throw planRequired('pro', `Your plan includes ${max} project${max === 1 ? '' : 's'}. Upgrade to add more.`, {
          limit: 'max_projects',
        });
      }
      const orgDefault = can(org, 'org_default_policy') ? org.default_policy : null;
      const now = Date.now();
      const row: ProjectRow = {
        id: newId('prj'),
        org_id: org.id,
        name: input.name,
        slug: input.slug ?? (await freeSlug(org.id, input.name)),
        repository_url: input.repository_url ?? null,
        description: input.description ?? '',
        environments: {
          baseline: { ...DEFAULT_ENVIRONMENTS.baseline, ...input.environments?.baseline },
          candidate: { ...DEFAULT_ENVIRONMENTS.candidate, ...input.environments?.candidate },
        },
        policy: { ...DEFAULT_POLICY, ...orgDefault, ...input.policy },
        retention_days: input.retention_days ?? null,
        created_at: now,
        updated_at: now,
      };
      const inserted = await exec(
        `INSERT INTO parity.projects (id, org_id, name, slug, repository_url, description, environments, policy,
                                      retention_days, created_at, updated_at, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10, $11, $12)
         ON CONFLICT (org_id, slug) DO NOTHING`,
        [
          row.id,
          row.org_id,
          row.name,
          row.slug,
          row.repository_url,
          row.description,
          jsonb(row.environments),
          jsonb(row.policy),
          row.retention_days,
          row.created_at,
          row.updated_at,
          auth.user.id,
        ],
      );
      if (inserted === 0) throw slugTaken();
      await recordAudit({
        orgId: org.id,
        projectId: row.id,
        actor: actorOf(auth),
        action: 'project.create',
        targetType: 'project',
        targetId: row.id,
        metadata: { name: row.name, slug: row.slug },
        ip,
      });
      return projectDto(row, org);
    }),
  );
  capture('project_created', { userId: auth.user.id, orgId: access.org.id, properties: { project_id: created.id } });
  return created;
}

export async function updateProject(auth: AuthContext, orgRef: string, projectRef: string, body: unknown, ip: string | null = null): Promise<ProjectDto> {
  const { project, org } = await requireProject(auth, orgRef, projectRef, 'admin');
  const input = parse(updateSchema, body);
  if (input.retention_days !== undefined && input.retention_days !== project.retention_days) {
    checkRetention(org, input.retention_days);
  }
  const next: ProjectRow = {
    ...project,
    name: input.name ?? project.name,
    slug: input.slug ?? project.slug,
    repository_url: input.repository_url === undefined ? project.repository_url : input.repository_url,
    description: input.description ?? project.description,
    environments: {
      baseline: input.environments?.baseline ?? project.environments.baseline,
      candidate: input.environments?.candidate ?? project.environments.candidate,
    },
    policy: { ...DEFAULT_POLICY, ...project.policy, ...input.policy },
    retention_days: input.retention_days === undefined ? project.retention_days : input.retention_days,
    updated_at: Date.now(),
  };
  const changed = (Object.keys(input) as (keyof typeof input)[]).filter((k) => input[k] !== undefined);
  const pick = (row: ProjectRow) => Object.fromEntries(changed.map((k) => [k, row[k]]));

  return insertOrUpdate(() =>
    tx(async () => {
      await exec(
        `UPDATE parity.projects SET name = $1, slug = $2, repository_url = $3, description = $4, environments = $5::jsonb,
                                    policy = $6::jsonb, retention_days = $7, updated_at = $8 WHERE id = $9`,
        [
          next.name,
          next.slug,
          next.repository_url,
          next.description,
          jsonb(next.environments),
          jsonb(next.policy),
          next.retention_days,
          next.updated_at,
          project.id,
        ],
      );
      await recordAudit({
        orgId: org.id,
        projectId: project.id,
        actor: actorOf(auth),
        action: 'project.update',
        targetType: 'project',
        targetId: project.id,
        metadata: { before: pick(project), after: pick(next) },
        ip,
      });
      return projectDto(next, org);
    }),
  );
}

/** Deletes the project with its tokens, runs, scenarios, reviews (cascade) and run artifacts. */
export async function deleteProject(auth: AuthContext, orgRef: string, projectRef: string, ip: string | null = null): Promise<void> {
  const { project, org } = await requireProject(auth, orgRef, projectRef, 'admin');
  await tx(async () => {
    await enqueueRunsBlobPurge('r.project_id = $1', [project.id]);
    await exec('DELETE FROM parity.projects WHERE id = $1', [project.id]);
    await recordAudit({
      orgId: org.id,
      projectId: project.id,
      actor: actorOf(auth),
      action: 'project.delete',
      targetType: 'project',
      targetId: project.id,
      metadata: { name: project.name, slug: project.slug },
      ip,
    });
  });
  background('blob-purge', () => drainBlobPurgeQueue());
}
