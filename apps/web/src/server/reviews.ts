/**
 * Review / approval of differences.
 *
 * A review is keyed by its full scope:
 *   (project_id, scenario_id, difference_id, baseline_revision, candidate_revision, config_fingerprint)
 * and applies to a difference in a run only when EVERY component matches
 * exactly (a missing revision is stored as the empty string on both sides).
 * `scopeMatch` below is the single definition of that match; every query
 * that decides "is this difference classified?" uses it, and there is
 * deliberately no fuzzy fallback. The database enforces one row per scope
 * (`reviews_scope_key`).
 *
 * Classifications made under any other scope are surfaced only as `prior`
 * hints and never affect the effective classification.
 */
import { z } from 'zod';
import type {
  Classification,
  DifferenceReviewState,
  PriorClassification,
  PutReviewsResponse,
  ReviewDto,
  ReviewRollup,
  RunReviewsResponse,
} from '../lib/api-types.ts';
import { requireRun, type AuthContext, type RunAccess, type RunRow } from './access.ts';
import { capture } from './adapters/analytics/index.ts';
import { actorOf, recordAudit } from './audit.ts';
import { exec, maybeOne, one, query, tx } from './db.ts';
import { can, canReview, planRequired, requireCapability } from './entitlements.ts';
import { HttpError, forbidden } from './errors.ts';
import { iso, parse } from './http.ts';
import { newId } from './ids.ts';

export interface ReviewScope {
  project_id: string;
  baseline_revision: string;
  candidate_revision: string;
  config_fingerprint: string;
}

export function scopeOf(run: RunRow): ReviewScope {
  return {
    project_id: run.project_id,
    baseline_revision: run.baseline_revision ?? '',
    candidate_revision: run.candidate_revision ?? '',
    config_fingerprint: run.config_fingerprint,
  };
}

/**
 * SQL condition: review `v` applies to difference `d` of run `r`.
 * Aliases: v = parity.reviews, r = parity.runs, d = parity.run_differences.
 * All six scope columns are NOT NULL, so plain equality is exact.
 */
export const scopeMatch = (v: string, r: string, d: string): string =>
  `${v}.project_id = ${r}.project_id
   AND ${v}.scenario_id = ${d}.scenario_id
   AND ${v}.difference_id = ${d}.difference_id
   AND ${v}.baseline_revision = ${r}.baseline_revision
   AND ${v}.candidate_revision = ${r}.candidate_revision
   AND ${v}.config_fingerprint = ${r}.config_fingerprint`;

/** FROM clause: differences of one run (`$1`) with the review that applies to each, if any. */
const DIFFERENCES_WITH_REVIEW = `parity.run_differences d
  JOIN parity.runs r ON r.id = d.run_id
  LEFT JOIN parity.reviews v ON ${scopeMatch('v', 'r', 'd')}`;

const ROLLUP_COLUMNS = `COUNT(*)::int AS total,
  (COUNT(*) FILTER (WHERE v.id IS NULL))::int AS unreviewed,
  (COUNT(*) FILTER (WHERE v.classification = 'regression'))::int AS regression,
  (COUNT(*) FILTER (WHERE v.classification = 'intentional'))::int AS intentional,
  (COUNT(*) FILTER (WHERE v.classification = 'nondeterministic'))::int AS nondeterministic`;

/** Subquery (run id = `$1`): one rollup row per scenario id that has differences. */
export const ROLLUP_BY_SCENARIO_SQL = `SELECT d.scenario_id, ${ROLLUP_COLUMNS}
   FROM ${DIFFERENCES_WITH_REVIEW}
  WHERE d.run_id = $1
  GROUP BY d.scenario_id`;

/** Number of differences of run `r` that no review applies to (correlated subquery on alias `r`). */
export const UNREVIEWED_COUNT_SQL = (r: string): string =>
  `(SELECT COUNT(*)::int FROM parity.run_differences d
     WHERE d.run_id = ${r}.id
       AND NOT EXISTS (SELECT 1 FROM parity.reviews v WHERE ${scopeMatch('v', r, 'd')}))`;

export const emptyRollup = (): ReviewRollup => ({
  total: 0,
  unreviewed: 0,
  regression: 0,
  intentional: 0,
  nondeterministic: 0,
});

export async function rollupForRun(runId: string): Promise<ReviewRollup> {
  return one<ReviewRollup>(`SELECT ${ROLLUP_COLUMNS} FROM ${DIFFERENCES_WITH_REVIEW} WHERE d.run_id = $1`, [runId]);
}

export async function rollupForScenario(runId: string, scenarioId: string): Promise<ReviewRollup | null> {
  const row = await one<ReviewRollup>(
    `SELECT ${ROLLUP_COLUMNS} FROM ${DIFFERENCES_WITH_REVIEW} WHERE d.run_id = $1 AND d.scenario_id = $2`,
    [runId, scenarioId],
  );
  return row.total === 0 ? null : row;
}

interface ReviewRow {
  id: string;
  scenario_id: string;
  difference_id: string;
  baseline_revision: string;
  candidate_revision: string;
  config_fingerprint: string;
  classification: Exclude<Classification, 'unreviewed'>;
  note: string;
  updated_by: string | null;
  updated_by_email: string | null;
  updated_at: number;
}

const REVIEW_COLUMNS = `v.id, v.scenario_id, v.difference_id, v.baseline_revision, v.candidate_revision,
  v.config_fingerprint, v.classification, v.note, v.updated_by, v.updated_at, u.email AS updated_by_email`;

function reviewDto(row: ReviewRow): ReviewDto {
  return {
    scenario_id: row.scenario_id,
    difference_id: row.difference_id,
    classification: row.classification,
    note: row.note,
    reviewed_by: { id: row.updated_by, email: row.updated_by_email },
    reviewed_at: iso(row.updated_at),
  };
}

function matchesScope(row: ReviewRow, scope: ReviewScope): boolean {
  return (
    row.baseline_revision === scope.baseline_revision &&
    row.candidate_revision === scope.candidate_revision &&
    row.config_fingerprint === scope.config_fingerprint
  );
}

/** Reviews that apply to this run (exact scope) for differences present in it. */
export async function reviewsForRun(runId: string): Promise<ReviewDto[]> {
  const rows = await query<ReviewRow>(
    `SELECT ${REVIEW_COLUMNS}
       FROM parity.run_differences d
       JOIN parity.runs r ON r.id = d.run_id
       JOIN parity.reviews v ON ${scopeMatch('v', 'r', 'd')}
       LEFT JOIN x1991.users u ON u.id = v.updated_by
      WHERE d.run_id = $1
      ORDER BY d.scenario_id, d.difference_id`,
    [runId],
  );
  return rows.map(reviewDto);
}

export async function listRunReviews(auth: AuthContext, orgRef: string, runId: string): Promise<RunReviewsResponse> {
  const { run } = await requireRun(auth, orgRef, runId);
  const scope = scopeOf(run);
  return {
    scope: {
      project_id: scope.project_id,
      baseline_revision: scope.baseline_revision || null,
      candidate_revision: scope.candidate_revision || null,
      config_fingerprint: scope.config_fingerprint,
    },
    reviews: await reviewsForRun(run.id),
    rollup: await rollupForRun(run.id),
  };
}

const MAX_PRIOR_HINTS = 5;

/**
 * Effective review + prior hints for every difference of one scenario in a run.
 * Only differences that exist in this run's scenario are returned.
 */
export async function reviewStatesForScenario(run: RunRow, scenarioId: string): Promise<Record<string, DifferenceReviewState>> {
  const scope = scopeOf(run);
  const differences = await query<{ difference_id: string }>(
    'SELECT difference_id FROM parity.run_differences WHERE run_id = $1 AND scenario_id = $2',
    [run.id, scenarioId],
  );
  const states: Record<string, DifferenceReviewState> = {};
  for (const { difference_id: id } of differences) {
    states[id] = { difference_id: id, classification: 'unreviewed', review: null, prior: [] };
  }
  if (differences.length === 0) return states;

  // Same project and scenario only. Exact-scope rows first so the cap can never hide them.
  const rows = await query<ReviewRow>(
    `SELECT ${REVIEW_COLUMNS}
       FROM parity.reviews v LEFT JOIN x1991.users u ON u.id = v.updated_by
      WHERE v.project_id = $1 AND v.scenario_id = $2
      ORDER BY (v.baseline_revision = $3 AND v.candidate_revision = $4 AND v.config_fingerprint = $5) DESC,
               v.updated_at DESC
      LIMIT 5000`,
    [scope.project_id, scenarioId, scope.baseline_revision, scope.candidate_revision, scope.config_fingerprint],
  );
  for (const row of rows) {
    const state = states[row.difference_id];
    if (!state) continue;
    if (matchesScope(row, scope)) {
      state.classification = row.classification;
      state.review = reviewDto(row);
      continue;
    }
    if (state.prior.length >= MAX_PRIOR_HINTS) continue;
    const differs: PriorClassification['differs'] = [];
    if (row.baseline_revision !== scope.baseline_revision) differs.push('baseline_revision');
    if (row.candidate_revision !== scope.candidate_revision) differs.push('candidate_revision');
    if (row.config_fingerprint !== scope.config_fingerprint) differs.push('config_fingerprint');
    state.prior.push({
      classification: row.classification,
      note: row.note,
      reviewed_by: { id: row.updated_by, email: row.updated_by_email },
      reviewed_at: iso(row.updated_at),
      baseline_revision: row.baseline_revision || null,
      candidate_revision: row.candidate_revision || null,
      config_fingerprint: row.config_fingerprint,
      differs,
    });
  }
  return states;
}

// ---- writes ----------------------------------------------------------------

const itemSchema = z.object({
  scenario_id: z.string().min(1).max(300),
  difference_id: z.string().min(1).max(200),
  classification: z.enum(['unreviewed', 'regression', 'intentional', 'nondeterministic']),
  note: z.string().max(2000).optional(),
});
const bulkSchema = z.object({ items: z.array(itemSchema).min(1).max(1000) });

export function assertCanReview(access: RunAccess): void {
  if (access.role === 'viewer') throw forbidden('Viewers cannot review differences');
  requireCapability(access.org, 'review');
  if (!canReview(access.org, access.role)) {
    if (!can(access.org, 'review_by_members')) {
      throw planRequired('team', 'Review by members who are not admins requires the Team plan.', {
        capability: 'review_by_members',
      });
    }
    throw forbidden();
  }
}

export async function putReview(auth: AuthContext, orgRef: string, runId: string, body: unknown, ip: string | null = null): Promise<PutReviewsResponse> {
  return applyReviews(auth, orgRef, runId, [parse(itemSchema, body)], ip);
}

export async function putReviewsBulk(auth: AuthContext, orgRef: string, runId: string, body: unknown, ip: string | null = null): Promise<PutReviewsResponse> {
  return applyReviews(auth, orgRef, runId, parse(bulkSchema, body).items, ip);
}

async function applyReviews(
  auth: AuthContext,
  orgRef: string,
  runId: string,
  items: z.infer<typeof itemSchema>[],
  ip: string | null,
  at = Date.now(),
): Promise<PutReviewsResponse> {
  const access = await requireRun(auth, orgRef, runId);
  assertCanReview(access);
  const { run, org } = access;
  const user = auth.user;
  const scope = scopeOf(run);

  const response = await tx(async () => {
    const results: PutReviewsResponse['results'] = [];
    for (const item of items) {
      const key = [
        scope.project_id,
        item.scenario_id,
        item.difference_id,
        scope.baseline_revision,
        scope.candidate_revision,
        scope.config_fingerprint,
      ];
      // The difference must exist in THIS run; reviews cannot be created for arbitrary ids.
      const present = await maybeOne(
        'SELECT 1 AS ok FROM parity.run_differences WHERE run_id = $1 AND scenario_id = $2 AND difference_id = $3',
        [run.id, item.scenario_id, item.difference_id],
      );
      if (!present) throw new HttpError(404, 'difference_not_found', 'That difference is not part of this run');

      const existing = await maybeOne<{ id: string; classification: Classification; note: string }>(
        `SELECT id, classification, note FROM parity.reviews
          WHERE project_id = $1 AND scenario_id = $2 AND difference_id = $3
            AND baseline_revision = $4 AND candidate_revision = $5 AND config_fingerprint = $6
          FOR UPDATE`,
        key,
      );
      const before = { classification: existing?.classification ?? 'unreviewed', note: existing?.note ?? '' };
      const after = {
        classification: item.classification,
        note: item.classification === 'unreviewed' ? '' : (item.note ?? before.note),
      };
      const changed = before.classification !== after.classification || before.note !== after.note;
      if (changed) {
        if (after.classification === 'unreviewed') {
          if (existing) await exec('DELETE FROM parity.reviews WHERE id = $1', [existing.id]);
        } else {
          // Upsert on the full scope: two reviewers racing on a new review cannot create two rows.
          await exec(
            `INSERT INTO parity.reviews (project_id, scenario_id, difference_id, baseline_revision, candidate_revision,
                                         config_fingerprint, id, classification, note, updated_by, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
             ON CONFLICT ON CONSTRAINT reviews_scope_key
             DO UPDATE SET classification = EXCLUDED.classification, note = EXCLUDED.note,
                           updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
            [...key, newId('rev'), after.classification, after.note, user.id, at],
          );
        }
        await recordAudit({
          orgId: org.id,
          projectId: run.project_id,
          actor: actorOf(auth),
          action: 'review.set',
          targetType: 'difference',
          targetId: item.difference_id,
          metadata: {
            run_id: run.id,
            scenario_id: item.scenario_id,
            scope: {
              baseline_revision: scope.baseline_revision,
              candidate_revision: scope.candidate_revision,
              config_fingerprint: scope.config_fingerprint,
            },
            before,
            after,
          },
          ip,
          at,
        });
      }
      results.push({
        scenario_id: item.scenario_id,
        difference_id: item.difference_id,
        classification: after.classification,
        changed,
      });
    }
    return { results, rollup: await rollupForRun(run.id) };
  });
  const changed = response.results.filter((r) => r.changed).length;
  if (changed > 0) {
    capture('review_classified', { userId: user.id, orgId: org.id, properties: { project_id: run.project_id, run_id: run.id, count: changed } });
  }
  return response;
}

/** Internal: used by the seed script to backdate demo reviews. */
export function applyReviewsAt(
  auth: AuthContext,
  orgRef: string,
  runId: string,
  items: z.infer<typeof itemSchema>[],
  at: number,
): Promise<PutReviewsResponse> {
  return applyReviews(auth, orgRef, runId, items, null, at);
}
