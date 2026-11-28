/**
 * View-model for the workspace. Screens depend on these types and on the
 * `RunSource` interface, not on where the data comes from: the hosted API and
 * the public demo (fixture reports, no account) are two implementations.
 */
import type { Difference, Outcome, PolicyResult, ReasonCode, Report, ScenarioResult, ScenarioSource, StateStatus, Summary } from '@x1991/parity-report';
import type { Tone } from '@x1991/ui';

export type Classification = 'unreviewed' | 'regression' | 'intentional' | 'nondeterministic';
export const CLASSIFICATIONS: Classification[] = ['unreviewed', 'regression', 'intentional', 'nondeterministic'];

export const CLASSIFICATION_LABEL: Record<Classification, string> = {
  unreviewed: 'Unreviewed',
  regression: 'Regression',
  intentional: 'Intentional',
  nondeterministic: 'Nondeterministic',
};

export interface ReviewEntry {
  classification: Classification;
  note?: string;
  by?: string;
  at?: string;
}

/** An earlier decision about the same difference under a different scope. Shown as a hint, never applied. */
export interface PriorHint {
  classification: Classification;
  by?: string;
  at?: string;
  baselineRevision?: string;
  candidateRevision?: string;
  sameConfig: boolean;
}

export interface ReviewRollup {
  total: number;
  unreviewed: number;
  regression: number;
  intentional: number;
  nondeterministic: number;
}

export interface ScenarioRow {
  id: string;
  name: string;
  outcome: Outcome;
  reasonCode?: ReasonCode;
  source: ScenarioSource;
  tags: string[];
  differences: number;
  mutating: boolean;
  durationMs: number;
  steps: number;
  review: ReviewRollup;
}

export interface RunMeta {
  id: string;
  /** Engine run id (`run_…`). */
  runId: string;
  verdict: 'pass' | 'fail';
  exitCode: number;
  summary: Summary;
  startedAt: string;
  durationMs: number;
  seed: number;
  toolVersion: string;
  configFingerprint: string;
  cancelled: boolean;
  baseline: { url: string; revision?: string };
  candidate: { url: string; revision?: string };
  repository?: string;
  ref?: string;
  pullRequest?: number;
  workflowRunUrl?: string;
  violations: string[];
  warnings: string[];
  /** Whether both environments started from the same state. Absent when the run did not say. */
  state?: { status: StateStatus; message?: string };
  /** How much of the responses the uploaded copy carries. */
  shared?: 'full' | 'differences' | 'outline';
}

/** How the unchanged scenarios break down, in the CLI's words. Empty when every one matched on success. */
export function matchedBreakdown(summary: Summary): string | undefined {
  const m = summary.matched;
  if (!m || summary.unchanged === 0) return undefined;
  const unsettled = m.unsettled_error ?? 0;
  if (m.expected_error === 0 && unsettled === 0 && m.unexpected_error === 0) return undefined;
  const parts = [`${m.success} on a successful response`];
  if (m.expected_error > 0) parts.push(`${m.expected_error} on an expected error`);
  if (unsettled > 0) parts.push(`${unsettled} on an edge-case error (validity not settled)`);
  if (m.unexpected_error > 0) parts.push(`${m.unexpected_error} on an unexpected error (not exercised)`);
  return parts.join(' · ');
}

/** One line on the starting state, in the CLI's words. */
export function stateLine(state: RunMeta['state']): string | undefined {
  if (!state) return undefined;
  switch (state.status) {
    case 'not_needed':
      return undefined;
    case 'prepared':
      return 'Prepared (reset and seed ran on both environments; not verified by a probe)';
    case 'equivalent':
      return 'The same on the configured probes (state they do not read was not compared)';
    case 'differs':
      return 'Differs (verify probes returned different answers)';
    case 'failed':
      return `Could not be prepared — ${state.message ?? 'a step failed'}`;
    case 'not_verified':
      return 'Not verified (scenarios change state; nothing resets, seeds or checks it)';
  }
}

export interface ScenarioDetail {
  scenario: ScenarioResult;
  reviews: Record<string, ReviewEntry>;
  prior: Record<string, PriorHint[]>;
}

export interface RunSource {
  run: RunMeta;
  scenarios: ScenarioRow[];
  loadScenario(id: string): Promise<ScenarioDetail>;
  classify(scenarioId: string, differenceIds: string[], classification: Classification, note?: string): Promise<void>;
  canReview: boolean;
  /** Why review is unavailable (plan, role, demo). */
  reviewNote?: string;
}

// ───────────────────────────── presentation helpers ─────────────────────────────

export const OUTCOME_ORDER: Outcome[] = ['changed', 'error', 'inconclusive', 'skipped', 'unchanged'];

export const OUTCOME_LABEL: Record<Outcome, string> = {
  changed: 'Changed',
  error: 'Error',
  inconclusive: 'Inconclusive',
  skipped: 'Skipped',
  unchanged: 'Unchanged',
};

export function outcomeTone(outcome: Outcome): Tone {
  return outcome === 'changed' ? 'bad' : outcome === 'unchanged' ? 'ok' : outcome === 'skipped' ? 'neutral' : 'warn';
}

export function outcomeShape(outcome: Outcome): 'filled' | 'ring' | 'dash' {
  return outcome === 'inconclusive' ? 'ring' : outcome === 'skipped' ? 'dash' : 'filled';
}

export function emptyRollup(): ReviewRollup {
  return { total: 0, unreviewed: 0, regression: 0, intentional: 0, nondeterministic: 0 };
}

export function rollup(differences: Difference[], reviews: Record<string, ReviewEntry>): ReviewRollup {
  const out = emptyRollup();
  for (const d of differences) {
    out.total += 1;
    out[reviews[d.id]?.classification ?? 'unreviewed'] += 1;
  }
  return out;
}

export function allDifferences(scenario: ScenarioResult): Difference[] {
  return scenario.steps.flatMap((step) => step.differences);
}

export function shortRevision(revision?: string): string {
  if (!revision) return '—';
  return /^[0-9a-f]{12,}$/i.test(revision) ? revision.slice(0, 7) : revision.length > 24 ? `${revision.slice(0, 23)}…` : revision;
}

/** Only ever link to GitHub with values that look like what they claim to be. */
export function commitUrl(repository?: string, revision?: string): string | undefined {
  if (!repository || !revision) return undefined;
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository) || !/^[0-9a-f]{7,40}$/i.test(revision)) return undefined;
  return `https://github.com/${repository}/commit/${revision}`;
}

export function pullRequestUrl(repository?: string, number?: number): string | undefined {
  if (!repository || !number || !/^[\w.-]+\/[\w.-]+$/.test(repository) || !Number.isInteger(number)) return undefined;
  return `https://github.com/${repository}/pull/${number}`;
}

export function compareUrl(repository?: string, base?: string, head?: string): string | undefined {
  if (!repository || !base || !head || !/^[\w.-]+\/[\w.-]+$/.test(repository)) return undefined;
  if (!/^[0-9a-f]{7,40}$/i.test(base) || !/^[0-9a-f]{7,40}$/i.test(head)) return undefined;
  return `https://github.com/${repository}/compare/${base}...${head}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  const minutes = Math.floor(ms / 60_000);
  return `${minutes}m ${Math.round((ms % 60_000) / 1000)}s`;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} kB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

const RELATIVE = new Intl.RelativeTimeFormat('en', { numeric: 'auto' });

export function relativeTime(iso: string, now: number = Date.now()): string {
  const then = new Date(iso).getTime();
  if (Number.isNaN(then)) return '';
  const seconds = Math.round((then - now) / 1000);
  const table: Array<[number, Intl.RelativeTimeFormatUnit]> = [
    [60, 'second'],
    [3600, 'minute'],
    [86400, 'hour'],
    [604800, 'day'],
    [2629800, 'week'],
    [31557600, 'month'],
  ];
  let unitSeconds = 1;
  for (const [limit, unit] of table) {
    if (Math.abs(seconds) < limit) return RELATIVE.format(Math.round(seconds / unitSeconds), unit);
    unitSeconds = limit;
  }
  return RELATIVE.format(Math.round(seconds / 31557600), 'year');
}

export function absoluteTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('en', { year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', timeZoneName: 'short' });
}

/** A one-line, deterministic description of a run's result. */
export function runHeadline(summary: Summary, cancelled = false): string {
  if (cancelled) return 'Run cancelled';
  if (summary.changed > 0) return `Behaviour changed in ${summary.changed} of ${summary.total} scenarios`;
  if (summary.errors > 0) return `${summary.errors} ${summary.errors === 1 ? 'scenario' : 'scenarios'} could not be executed`;
  if (summary.unchanged === 0) return 'Nothing was compared';
  // Equal errors are not a result worth the words "no changes" (same wording as the CLI).
  const unexercised = summary.matched?.unexpected_error ?? 0;
  if (unexercised > 0 && (summary.matched?.success ?? 0) === 0) return `Nothing was verified: ${unexercised} matched only on error responses`;
  const suffix = unexercised > 0 ? `; ${unexercised} matched only on an unexpected error` : '';
  if (summary.inconclusive > 0) return `No behavioural changes; ${summary.inconclusive} inconclusive${suffix}`;
  return `No behavioural changes across ${summary.total} scenarios${suffix}`;
}

export function runTitle(run: Pick<RunMeta, 'pullRequest' | 'ref' | 'candidate'>): string {
  if (run.pullRequest) return `Pull request #${run.pullRequest}`;
  if (run.ref) return run.ref.replace(/^refs\/heads\//, '');
  return shortRevision(run.candidate.revision);
}

// ───────────────────────────── report → view-model ─────────────────────────────

export function runMetaFromReport(report: Report, id = report.run.id): RunMeta {
  const policy: PolicyResult & { warnings?: string[] } = report.policy;
  return {
    id,
    runId: report.run.id,
    verdict: policy.verdict,
    exitCode: policy.exit_code,
    summary: report.summary,
    startedAt: report.run.started_at,
    durationMs: report.run.duration_ms,
    seed: report.run.seed,
    toolVersion: report.run.tool.version,
    configFingerprint: report.run.config_fingerprint,
    cancelled: report.run.cancelled,
    baseline: { url: report.run.baseline.url, revision: report.run.baseline.revision },
    candidate: { url: report.run.candidate.url, revision: report.run.candidate.revision },
    repository: report.run.git?.repository,
    ref: report.run.git?.ref,
    pullRequest: report.run.git?.pull_request,
    workflowRunUrl: report.run.git?.workflow_run_url,
    violations: policy.violations,
    warnings: policy.warnings ?? [],
    state: report.state ? { status: report.state.status, message: report.state.message } : undefined,
    shared: report.run.shared,
  };
}

export function scenarioRowFromResult(scenario: ScenarioResult, reviews: Record<string, ReviewEntry> = {}): ScenarioRow {
  return {
    id: scenario.id,
    name: scenario.name,
    outcome: scenario.outcome,
    reasonCode: scenario.reason_code,
    source: scenario.source,
    tags: scenario.tags,
    differences: scenario.steps.reduce((n, step) => n + step.differences.length, 0),
    mutating: scenario.mutating,
    durationMs: scenario.duration_ms,
    steps: scenario.steps.length,
    review: rollup(allDifferences(scenario), reviews),
  };
}
