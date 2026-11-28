/** Read side of runs and scenarios. */
import { z } from 'zod';
import type { ScenarioResult } from '@x1991/parity-report';
import type {
  ReviewRollup,
  RunDetailResponse,
  RunSummaryDto,
  RunsResponse,
  ScenarioDetailResponse,
  ScenarioRowDto,
  Verdict,
} from '../lib/api-types.ts';
import { requireProject, requireRun, type AuthContext, type RunRow } from './access.ts';
import { enqueueBlobPurge, drainBlobPurgeQueue, readScenarioPayload } from './artifacts.ts';
import { actorOf, recordAudit } from './audit.ts';
import { background } from './background.ts';
import { exec, maybeOne, query, tx, type Param } from './db.ts';
import { canReview } from './entitlements.ts';
import { badRequest, notFound } from './errors.ts';
import { decodeCursor, encodeCursor, iso, isoOrNull } from './http.ts';
import { ROLLUP_BY_SCENARIO_SQL, emptyRollup, reviewStatesForScenario, rollupForScenario } from './reviews.ts';

export function runSummary(row: RunRow): RunSummaryDto {
  return {
    id: row.id,
    project_id: row.project_id,
    report_run_id: row.report_run_id,
    verdict: row.verdict === 'pass' ? 'pass' : 'fail',
    exit_code: row.exit_code,
    summary: {
      total: row.total,
      unchanged: row.unchanged,
      changed: row.changed,
      errors: row.errors,
      inconclusive: row.inconclusive,
      skipped: row.skipped,
      differences: row.differences,
      requests: row.requests,
      ...(row.coverage?.matched ? { matched: row.coverage.matched } : {}),
    },
    seed: Number(row.seed),
    baseline: { url: row.baseline_url, revision: row.baseline_revision || null },
    candidate: { url: row.candidate_url, revision: row.candidate_revision || null },
    pull_request: row.pull_request,
    repository: row.repository,
    ref: row.ref,
    workflow_run_url: row.workflow_run_url,
    config_fingerprint: row.config_fingerprint,
    tool_version: row.tool_version,
    started_at: iso(row.started_at),
    finished_at: isoOrNull(row.finished_at),
    duration_ms: Number(row.duration_ms),
    cancelled: row.cancelled === true,
    dry_run: row.dry_run === true,
    created_at: iso(row.created_at),
    coverage: row.coverage ?? null,
  };
}

const cursorSchema = z.tuple([z.number().int(), z.string().max(64)]);

export interface RunListQuery {
  cursor: string | null;
  limit: number;
  verdict: string | null;
  pullRequest: string | null;
}

/** Newest first, keyset-paginated on (started_at, id). */
export async function listRuns(auth: AuthContext, orgRef: string, projectRef: string, q: RunListQuery): Promise<RunsResponse> {
  const { project } = await requireProject(auth, orgRef, projectRef);
  const params: Param[] = [project.id];
  const where = ['project_id = $1'];
  const add = (value: Param): string => `$${params.push(value)}`;
  if (q.verdict !== null) {
    if (q.verdict !== 'pass' && q.verdict !== 'fail') throw badRequest('verdict must be pass or fail');
    where.push(`verdict = ${add(q.verdict satisfies Verdict)}`);
  }
  if (q.pullRequest !== null) {
    const pr = Number(q.pullRequest);
    if (q.pullRequest === '' || !Number.isInteger(pr) || pr < 0 || pr > 2_147_483_647) {
      throw badRequest('pr must be a pull request number');
    }
    where.push(`pull_request = ${add(pr)}`);
  }
  const cursor = decodeCursor(cursorSchema, q.cursor);
  if (cursor) where.push(`(started_at, id) < (${add(cursor[0])}, ${add(cursor[1])})`);
  const rows = await query<RunRow>(
    `SELECT * FROM parity.runs WHERE ${where.join(' AND ')} ORDER BY started_at DESC, id DESC LIMIT ${add(q.limit + 1)}`,
    params,
  );
  const slice = rows.slice(0, q.limit);
  const last = slice[slice.length - 1];
  return {
    runs: slice.map(runSummary),
    next_cursor: rows.length > q.limit && last ? encodeCursor([last.started_at, last.id]) : null,
  };
}

interface ScenarioLightRow {
  id: string;
  scenario_id: string;
  name: string;
  outcome: ScenarioRowDto['outcome'];
  reason_code: string | null;
  source_kind: string;
  source_operation: string | null;
  source_variation: string | null;
  tags: string[] | null;
  difference_count: number;
  mutating: boolean;
  duration_ms: number;
  step_count: number;
  truncated: boolean;
}

const LIGHT_COLUMNS = `s.id, s.scenario_id, s.name, s.outcome, s.reason_code, s.source_kind, s.source_operation,
  s.source_variation, s.tags, s.difference_count, s.mutating, s.duration_ms, s.step_count, s.truncated`;

function scenarioRowDto(row: ScenarioLightRow, review: ReviewRollup | null): ScenarioRowDto {
  return {
    id: row.id,
    scenario_id: row.scenario_id,
    name: row.name,
    outcome: row.outcome,
    reason_code: row.reason_code,
    source: { kind: row.source_kind, operation: row.source_operation, variation: row.source_variation },
    tags: Array.isArray(row.tags) ? row.tags : [],
    difference_count: row.difference_count,
    mutating: row.mutating,
    duration_ms: Number(row.duration_ms),
    step_count: row.step_count,
    truncated: row.truncated,
    review,
  };
}


/** Rows in the first slice of a run (`?limit=`): enough to fill the list and open the first scenarios. */
export const RUN_FIRST_SLICE = 200;

/**
 * A run with its scenario rows. With `limit`, only the first rows by position
 * are returned and `scenarios_truncated` says whether there are more. The
 * workspace asks for a first slice and the whole run in parallel, so the page is
 * usable in the time a small response takes, whatever the size of the run.
 */
export async function getRun(auth: AuthContext, orgRef: string, runId: string, options: { limit?: number } = {}): Promise<RunDetailResponse> {
  const { run, project, org, role } = await requireRun(auth, orgRef, runId);
  const limit = options.limit && options.limit > 0 ? Math.min(Math.floor(options.limit), 1000) : null;
  // Two plain queries joined here, not one SQL join. Joined in SQL, the planner
  // has to guess how many rows each side returns, and straight after a large
  // upload (before autovacuum has analysed the tables) it guesses "one" and
  // re-runs the rollup for every scenario: measured at 22 s for a 10,000-scenario
  // run, against ~60 ms this way. Neither query can be planned badly: one index
  // range scan each. No payloads are read.
  const [rows, rollups] = await Promise.all([
    query<ScenarioLightRow>(`SELECT ${LIGHT_COLUMNS} FROM parity.scenarios s WHERE s.run_id = $1 ORDER BY s.position${limit ? ` LIMIT ${limit + 1}` : ''}`, [run.id]),
    query<ReviewRollup & { scenario_id: string }>(ROLLUP_BY_SCENARIO_SQL, [run.id]),
  ]);
  const rollupByScenario = new Map(rollups.map(({ scenario_id, ...rollup }) => [scenario_id, rollup as ReviewRollup]));
  // The rollup total covers the whole run, also when the rows are a slice.
  const total = emptyRollup();
  for (const rollup of rollupByScenario.values()) for (const key of Object.keys(total) as (keyof ReviewRollup)[]) total[key] += rollup[key];
  const truncated = limit !== null && rows.length > limit;
  const scenarios = (truncated ? rows.slice(0, limit) : rows).map((row) => scenarioRowDto(row, rollupByScenario.get(row.scenario_id) ?? null));
  return {
    run: runSummary(run),
    project: { id: project.id, org_id: project.org_id, name: project.name, slug: project.slug, repository_url: project.repository_url },
    policy: run.policy,
    comparison: run.comparison,
    scenarios,
    scenarios_truncated: truncated,
    review: total,
    can_review: canReview(org, role),
  };
}

export async function getScenario(auth: AuthContext, orgRef: string, runId: string, scenarioRowId: string): Promise<ScenarioDetailResponse> {
  const { run, org, role } = await requireRun(auth, orgRef, runId);
  // Scoped by run id: a scenario id from another run (or tenant) never resolves here.
  const row = await maybeOne<ScenarioLightRow & { chunk_index: number; chunk_offset: number }>(
    `SELECT ${LIGHT_COLUMNS}, s.chunk_index, s.chunk_offset FROM parity.scenarios s WHERE s.run_id = $1 AND s.id = $2`,
    [run.id, scenarioRowId],
  );
  if (!row) throw notFound();
  // One chunk is fetched and decrypted; the blob key comes from the run row, never from the request.
  const result = await readScenarioPayload<ScenarioResult>(run.artifact_prefix, row.chunk_index, row.chunk_offset);
  return {
    run: runSummary(run),
    scenario: scenarioRowDto(row, await rollupForScenario(run.id, row.scenario_id)),
    result,
    reviews: await reviewStatesForScenario(run, row.scenario_id),
    can_review: canReview(org, role),
  };
}

/** Deletes the run, its scenario rows (cascade) and its artifacts in the blob store. */
export async function deleteRun(auth: AuthContext, orgRef: string, runId: string, ip: string | null = null): Promise<void> {
  const { run, org } = await requireRun(auth, orgRef, runId, 'admin');
  await tx(async () => {
    await enqueueBlobPurge(run.artifact_prefix, run.chunk_count);
    await exec('DELETE FROM parity.runs WHERE id = $1', [run.id]);
    await recordAudit({
      orgId: org.id,
      projectId: run.project_id,
      actor: actorOf(auth),
      action: 'run.delete',
      targetType: 'run',
      targetId: run.id,
      metadata: { report_run_id: run.report_run_id, started_at: iso(run.started_at) },
      ip,
    });
  });
  // The row is gone; the blobs follow now (and the cron drains whatever fails here).
  await drainBlobPurgeQueue().catch(() => background('blob-purge', () => drainBlobPurgeQueue()));
}
