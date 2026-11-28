'use client';

/** The hosted API as a `RunSource` for the workspace screens. */
import { api } from '@/lib/api-client';
import type { DifferenceReviewState, RunDetailResponse, RunSummaryDto, ScenarioRowDto } from '@/lib/api-types';
import type { ScenarioSource } from '@x1991/parity-report';
import { emptyRollup, type PriorHint, type ReviewEntry, type RunMeta, type RunSource, type ScenarioRow } from '@/components/workspace/model';

export function runMetaFromDto(run: RunSummaryDto, policy?: { violations: string[]; warnings?: string[] }): RunMeta {
  return {
    id: run.id,
    runId: run.report_run_id,
    verdict: run.verdict,
    exitCode: run.exit_code,
    summary: run.summary,
    startedAt: run.started_at,
    durationMs: run.duration_ms,
    seed: run.seed,
    toolVersion: run.tool_version,
    configFingerprint: run.config_fingerprint,
    cancelled: run.cancelled,
    baseline: { url: run.baseline.url, revision: run.baseline.revision ?? undefined },
    candidate: { url: run.candidate.url, revision: run.candidate.revision ?? undefined },
    repository: run.repository ?? undefined,
    ref: run.ref ?? undefined,
    pullRequest: run.pull_request ?? undefined,
    workflowRunUrl: run.workflow_run_url ?? undefined,
    violations: policy?.violations ?? [],
    warnings: policy?.warnings ?? [],
    state: run.coverage?.state,
    shared: run.coverage?.shared,
  };
}

function rowFromDto(row: ScenarioRowDto): ScenarioRow {
  return {
    id: row.id,
    name: row.name,
    outcome: row.outcome,
    reasonCode: (row.reason_code ?? undefined) as ScenarioRow['reasonCode'],
    source: { kind: row.source.kind as ScenarioSource['kind'], operation: row.source.operation ?? undefined, variation: row.source.variation ?? undefined },
    tags: row.tags,
    differences: row.difference_count,
    mutating: row.mutating,
    durationMs: row.duration_ms,
    steps: row.step_count,
    review: row.review ?? emptyRollup(),
  };
}

function reviewsFromState(states: Record<string, DifferenceReviewState>): { reviews: Record<string, ReviewEntry>; prior: Record<string, PriorHint[]> } {
  const reviews: Record<string, ReviewEntry> = {};
  const prior: Record<string, PriorHint[]> = {};
  for (const [id, state] of Object.entries(states)) {
    if (state.review) {
      reviews[id] = { classification: state.review.classification, note: state.review.note || undefined, by: state.review.reviewed_by.email ?? undefined, at: state.review.reviewed_at };
    }
    if (state.prior.length > 0) {
      prior[id] = state.prior.map((p) => ({
        classification: p.classification,
        by: p.reviewed_by.email ?? undefined,
        at: p.reviewed_at,
        baselineRevision: p.baseline_revision ?? undefined,
        candidateRevision: p.candidate_revision ?? undefined,
        sameConfig: !p.differs.includes('config_fingerprint'),
      }));
    }
  }
  return { reviews, prior };
}

export function createApiSource(org: string, detail: RunDetailResponse, reviewNote?: string): RunSource {
  const runId = detail.run.id;
  // Reviews are keyed by the report's scenario id, not the hosted row id.
  const scenarioIds = new Map(detail.scenarios.map((row) => [row.id, row.scenario_id]));
  return {
    run: runMetaFromDto(detail.run, detail.policy),
    scenarios: detail.scenarios.map(rowFromDto),
    canReview: detail.can_review,
    reviewNote,
    async loadScenario(id) {
      const response = await api.getScenario(org, runId, id);
      return { scenario: response.result, ...reviewsFromState(response.reviews) };
    },
    async classify(rowId, differenceIds, classification) {
      const scenario_id = scenarioIds.get(rowId);
      if (!scenario_id) throw new Error('Scenario not found in this run.');
      const items = differenceIds.map((difference_id) => ({ scenario_id, difference_id, classification }));
      if (items.length === 1) await api.putReview(org, runId, items[0]!);
      else await api.putReviews(org, runId, { items });
    },
  };
}
