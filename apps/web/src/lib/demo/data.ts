'use client';

/**
 * The public demo: the real workspace UI over fixture reports, with review
 * decisions kept in memory for the browser session. No account, no network
 * beyond fetching the static fixtures, nothing persisted.
 */
import type { Report } from '@x1991/parity-report';
import {
  allDifferences,
  runMetaFromReport,
  scenarioRowFromResult,
  type Classification,
  type PriorHint,
  type ReviewEntry,
  type RunMeta,
  type RunSource,
} from '@/components/workspace/model';

export const DEMO_PROJECT = { name: 'shop-api', repository: 'x1991labs/shop-api' };
const SEEDED_RUN = '01-pr-118-currency';

interface StoredReview extends ReviewEntry {
  scenarioId: string;
  differenceId: string;
  baselineRevision: string;
  candidateRevision: string;
  configFingerprint: string;
}

const reports = new Map<string, Promise<Report>>();
const reviews = new Map<string, StoredReview>();
let seeded: Promise<void> | undefined;

const key = (r: Pick<StoredReview, 'scenarioId' | 'differenceId' | 'baselineRevision' | 'candidateRevision' | 'configFingerprint'>) =>
  [r.scenarioId, r.differenceId, r.baselineRevision, r.candidateRevision, r.configFingerprint].join('\u001f');

async function getJson<T>(name: string): Promise<T> {
  const response = await fetch(`/demo/data/${name}.json`);
  if (!response.ok) throw new Error(`The demo data could not be loaded (${response.status}).`);
  return (await response.json()) as T;
}

export function loadDemoRuns(): Promise<RunMeta[]> {
  return getJson<{ runs: RunMeta[] }>('index').then((data) => data.runs);
}

export function loadDemoReport(name: string): Promise<Report> {
  let pending = reports.get(name);
  if (!pending) {
    pending = getJson<Report>(name);
    reports.set(name, pending);
    pending.catch(() => reports.delete(name));
  }
  return pending;
}

/** One earlier decision, so the "earlier decision" hint has something real to show. */
function seed(): Promise<void> {
  seeded ??= loadDemoReport(SEEDED_RUN)
    .then((report) => {
      for (const scenario of report.scenarios) {
        for (const d of allDifferences(scenario)) {
          if (d.kind !== 'field_added' || !d.path.endsWith('currency')) continue;
          const entry: StoredReview = {
            scenarioId: scenario.id,
            differenceId: d.id,
            baselineRevision: report.run.baseline.revision ?? '',
            candidateRevision: report.run.candidate.revision ?? '',
            configFingerprint: report.run.config_fingerprint,
            classification: 'intentional',
            by: 'Ada (demo)',
            at: report.run.finished_at,
          };
          reviews.set(key(entry), entry);
        }
      }
    })
    .catch(() => undefined);
  return seeded;
}

function scopeOf(report: Report) {
  return { baselineRevision: report.run.baseline.revision ?? '', candidateRevision: report.run.candidate.revision ?? '', configFingerprint: report.run.config_fingerprint };
}

/** Reviews that apply to this exact run: every part of the scope must match. */
function reviewsFor(report: Report, scenarioId: string): Record<string, ReviewEntry> {
  const scope = scopeOf(report);
  const out: Record<string, ReviewEntry> = {};
  for (const entry of reviews.values()) {
    if (entry.scenarioId === scenarioId && entry.baselineRevision === scope.baselineRevision && entry.candidateRevision === scope.candidateRevision && entry.configFingerprint === scope.configFingerprint) {
      out[entry.differenceId] = { classification: entry.classification, by: entry.by, at: entry.at, note: entry.note };
    }
  }
  return out;
}

function priorFor(report: Report, scenarioId: string): Record<string, PriorHint[]> {
  const scope = scopeOf(report);
  const out: Record<string, PriorHint[]> = {};
  for (const entry of reviews.values()) {
    if (entry.scenarioId !== scenarioId) continue;
    const sameScope = entry.baselineRevision === scope.baselineRevision && entry.candidateRevision === scope.candidateRevision && entry.configFingerprint === scope.configFingerprint;
    if (sameScope) continue;
    (out[entry.differenceId] ??= []).push({
      classification: entry.classification,
      by: entry.by,
      at: entry.at,
      baselineRevision: entry.baselineRevision,
      candidateRevision: entry.candidateRevision,
      sameConfig: entry.configFingerprint === scope.configFingerprint,
    });
  }
  return out;
}

export async function createDemoSource(name: string, options: { stress?: number } = {}): Promise<RunSource> {
  const [report] = await Promise.all([loadDemoReport(name), seed()]);
  let scenarios = report.scenarios;
  if (options.stress && options.stress > scenarios.length) {
    // Performance check: repeat the real scenarios until the list is `stress` long.
    const repeated = [];
    for (let i = 0; repeated.length < options.stress; i++) {
      const original = scenarios[i % scenarios.length]!;
      const copy = Math.floor(i / scenarios.length);
      repeated.push(copy === 0 ? original : { ...original, id: `${original.id}~${copy}`, name: `${original.name} (copy ${copy})` });
    }
    scenarios = repeated;
  }
  const byId = new Map(scenarios.map((scenario) => [scenario.id, scenario]));
  const run = runMetaFromReport(report, name);
  if (scenarios !== report.scenarios) {
    const count = (outcome: string) => scenarios.filter((s) => s.outcome === outcome).length;
    run.summary = { ...run.summary, total: scenarios.length, changed: count('changed'), unchanged: count('unchanged'), inconclusive: count('inconclusive'), errors: count('error'), skipped: count('skipped') };
  }
  return {
    run,
    scenarios: scenarios.map((scenario) => scenarioRowFromResult(scenario, reviewsFor(report, scenario.id))),
    canReview: true,
    reviewNote: 'Demo: classifications stay in this browser tab.',
    async loadScenario(id) {
      const scenario = byId.get(id);
      if (!scenario) throw new Error('Scenario not found in this run.');
      return { scenario, reviews: reviewsFor(report, id), prior: priorFor(report, id) };
    },
    async classify(scenarioId: string, differenceIds: string[], classification: Classification) {
      const scope = scopeOf(report);
      for (const differenceId of differenceIds) {
        const entry: StoredReview = { scenarioId, differenceId, ...scope, classification, by: 'you', at: new Date().toISOString() };
        if (classification === 'unreviewed') reviews.delete(key(entry));
        else reviews.set(key(entry), entry);
      }
    },
  };
}
