'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Difference, Exchange, Json, ScenarioResult, StepResult } from '@x1991/parity-report';
import { Badge, cn, Kbd, Skeleton, StatusDot } from '@x1991/ui';
import { JsonDiffView, JsonView } from './json-diff-view';
import {
  absoluteTime,
  CLASSIFICATION_LABEL,
  CLASSIFICATIONS,
  formatBytes,
  formatDuration,
  OUTCOME_LABEL,
  outcomeShape,
  outcomeTone,
  shortRevision,
  type Classification,
  type PriorHint,
  type ReviewEntry,
  type RunMeta,
  type ScenarioDetail,
} from './model';

type Tab = 'body' | 'headers' | 'request' | 'variables';

export interface ScenarioDetailProps {
  run: RunMeta;
  detail: ScenarioDetail | undefined;
  loading: boolean;
  error?: string;
  canReview: boolean;
  reviewNote?: string;
  onClassify: (differenceIds: string[], classification: Classification) => void;
  activeDifferenceId?: string;
  onActiveDifference: (id: string | undefined) => void;
  embedded?: boolean;
}

function has(value: unknown): boolean {
  return value !== undefined;
}

function glyph(d: Difference): { text: string; className: string; label: string } {
  const b = 'baseline' in d && has(d.baseline);
  const c = 'candidate' in d && has(d.candidate);
  if (b && !c) return { text: '−', className: 'text-bad', label: 'Removed' };
  if (!b && c) return { text: '+', className: 'text-ok', label: 'Added' };
  return { text: '~', className: 'text-warn', label: 'Changed' };
}

function where(d: Difference): string {
  if (d.location === 'status') return 'status';
  if (d.location === 'header') return `header ${d.path}`;
  if (d.location === 'assertion') return `assert ${d.path}`;
  return d.path;
}

/** Engine messages quote paths in backticks; render those as code. Text only — never HTML. */
function Message({ text }: { text: string }) {
  const parts = text.split(/(`[^`]+`)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.startsWith('`') && part.endsWith('`') && part.length > 2 ? (
          <code key={i} className="rounded-[3px] bg-hover px-1 py-px font-mono text-[11.5px] text-fg">
            {part.slice(1, -1)}
          </code>
        ) : (
          <span key={i}>{part}</span>
        ),
      )}
    </>
  );
}

function statusPair(step: StepResult): { baseline?: number; candidate?: number } {
  return { baseline: step.baseline?.response?.status, candidate: step.candidate?.response?.status };
}

function requestLine(step: StepResult): { method: string; path: string } | undefined {
  const request = step.baseline?.request ?? step.candidate?.request;
  if (!request) return undefined;
  let path = request.url;
  try {
    const url = new URL(request.url);
    path = url.pathname + url.search;
  } catch {
    /* keep the raw value */
  }
  return { method: request.method, path };
}

function ValueBlock({ label, value, present, redacted }: { label: string; value: Json | undefined; present: boolean; redacted?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="border-b border-line bg-surface px-3 py-1 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">{label}</div>
      {!present ? (
        <p className="px-3 py-2 text-[12px] italic text-fg-3">not present</p>
      ) : redacted ? (
        <p className="px-3 py-2 font-mono text-[12px] text-fg-3">[REDACTED]</p>
      ) : typeof value === 'object' && value !== null ? (
        <JsonView value={value} maxHeight={220} />
      ) : (
        <pre className="overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-[12px] text-fg">{JSON.stringify(value)}</pre>
      )}
    </div>
  );
}

function PriorHints({ hints, canReview, onApply }: { hints: PriorHint[]; canReview: boolean; onApply: (c: Classification) => void }) {
  if (hints.length === 0) return null;
  const latest = hints[0]!;
  return (
    <p className="flex flex-wrap items-center gap-x-1.5 gap-y-1 text-[12px] text-fg-2">
      <span className="text-fg-3">Earlier decision</span>
      <Badge outline>{CLASSIFICATION_LABEL[latest.classification]}</Badge>
      <span>
        {latest.by ? `by ${latest.by} ` : ''}
        for <span className="font-mono text-[11.5px]">{shortRevision(latest.baselineRevision)} → {shortRevision(latest.candidateRevision)}</span>
        {latest.sameConfig ? '' : ', under a different comparison configuration'}
        {latest.at ? ` · ${absoluteTime(latest.at)}` : ''}.
      </span>
      <span className="text-fg-3">It does not apply to these revisions.</span>
      {canReview ? (
        <button type="button" className="x-link text-fg" onClick={() => onApply(latest.classification)}>
          Apply the same here
        </button>
      ) : null}
    </p>
  );
}

function DifferenceRow({ difference, review, prior, open, active, canReview, reviewNote, scope, onToggle, onClassify }: { difference: Difference; review?: ReviewEntry; prior: PriorHint[]; open: boolean; active: boolean; canReview: boolean; reviewNote?: string; scope: string; onToggle: () => void; onClassify: (c: Classification) => void }) {
  const g = glyph(difference);
  const classification = review?.classification ?? 'unreviewed';
  return (
    <li data-difference={difference.id} className={cn('border-b border-line last:border-b-0', active && 'shadow-[inset_2px_0_0_var(--x-fg)]')}>
      <div className="flex items-start gap-2 px-3 py-2">
        <button type="button" onClick={onToggle} aria-expanded={open} className="flex min-w-0 flex-1 items-start gap-2 text-left">
          <span className={cn('mt-px w-3 shrink-0 text-center font-mono text-[12px]', g.className)} role="img" aria-label={g.label}>
            {g.text}
          </span>
          <span className="min-w-0 flex-1">
            {difference.message.includes(`\`${difference.path}\``) ? null : <span className="mb-0.5 block break-all font-mono text-[11.5px] text-fg-3">{where(difference)}</span>}
            <span className="block text-[13px] leading-relaxed text-fg">
              <Message text={difference.message} />
            </span>
            <span className="mt-1 flex flex-wrap gap-1 empty:hidden">
              {difference.nondeterministic ? <Badge tone="warn">varies between baseline runs</Badge> : null}
              {difference.redacted ? <Badge outline>values redacted</Badge> : null}
            </span>
          </span>
        </button>
        <label className="sr-only" htmlFor={`cls-${difference.id}`}>
          Classification
        </label>
        <select
          id={`cls-${difference.id}`}
          value={classification}
          disabled={!canReview}
          title={canReview ? scope : reviewNote}
          onChange={(event) => onClassify(event.target.value as Classification)}
          className={cn(
            'h-6 shrink-0 appearance-none rounded-[5px] border bg-raised bg-[length:9px] bg-[right_6px_center] bg-no-repeat pl-2 pr-5 text-[12px] disabled:opacity-60',
            classification === 'unreviewed' ? 'border-line-strong text-fg-2' : classification === 'regression' ? 'border-bad text-bad' : 'border-line-strong text-fg',
          )}
          style={{ backgroundImage: 'var(--x-chevron)' }}
        >
          {CLASSIFICATIONS.map((value) => (
            <option key={value} value={value}>
              {CLASSIFICATION_LABEL[value]}
            </option>
          ))}
        </select>
      </div>
      {open ? (
        <div className="space-y-2 px-3 pb-3 pl-8">
          {difference.location !== 'assertion' ? (
            <div className="grid overflow-hidden rounded-[var(--x-radius)] border border-line sm:grid-cols-2 sm:[&>*+*]:border-l sm:[&>*+*]:border-line">
              <ValueBlock label="Baseline" value={difference.baseline} present={'baseline' in difference && has(difference.baseline)} redacted={difference.redacted} />
              <ValueBlock label="Candidate" value={difference.candidate} present={'candidate' in difference && has(difference.candidate)} redacted={difference.redacted} />
            </div>
          ) : null}
          {typeof difference.delta === 'number' ? (
            <p className="font-mono text-[12px] text-fg-2">
              Δ {difference.delta > 0 ? '+' : ''}
              {Number(difference.delta.toPrecision(12))}
            </p>
          ) : null}
          <PriorHints hints={prior} canReview={canReview} onApply={onClassify} />
          {review && review.classification !== 'unreviewed' ? (
            <p className="text-[12px] text-fg-3">
              Classified {CLASSIFICATION_LABEL[review.classification].toLowerCase()}
              {review.by ? ` by ${review.by}` : ''}
              {review.at ? ` · ${absoluteTime(review.at)}` : ''}. {scope}
            </p>
          ) : (
            <p className="text-[12px] text-fg-3">{canReview ? scope : reviewNote}</p>
          )}
          <p className="font-mono text-[11px] text-fg-3">{difference.id}</p>
        </div>
      ) : null}
    </li>
  );
}

function HeadersTable({ step }: { step: StepResult }) {
  const b = step.baseline?.response?.headers ?? {};
  const c = step.candidate?.response?.headers ?? {};
  const names = [...new Set([...Object.keys(b), ...Object.keys(c)])].sort();
  const reported = new Set(step.differences.filter((d) => d.location === 'header').map((d) => d.path.toLowerCase()));
  if (names.length === 0) return <p className="px-3 py-6 text-[12.5px] text-fg-3">No response headers were recorded.</p>;
  return (
    <table className="w-full table-fixed border-collapse font-mono text-[12px]">
      <thead>
        <tr className="border-b border-line bg-surface text-left font-sans text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">
          <th className="w-[26%] px-3 py-1.5 font-medium">Header</th>
          <th className="px-3 py-1.5 font-medium">Baseline</th>
          <th className="px-3 py-1.5 font-medium">Candidate</th>
        </tr>
      </thead>
      <tbody>
        {names.map((name) => {
          const differs = b[name] !== c[name];
          const isReported = reported.has(name);
          return (
            <tr key={name} className={cn('border-b border-line last:border-b-0', isReported && 'bg-warn-soft')}>
              <td className="break-all px-3 py-1 align-top text-fg-2">
                {name}
                {differs && !isReported ? (
                  <span className="ml-1.5 text-fg-3" title="Differs, but this header is not in comparison.headers">
                    ≈
                  </span>
                ) : null}
              </td>
              <td className="break-all px-3 py-1 align-top text-fg">{b[name] ?? <span className="italic text-fg-3">not sent</span>}</td>
              <td className="break-all px-3 py-1 align-top text-fg">{c[name] ?? <span className="italic text-fg-3">not sent</span>}</td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function RequestPane({ label, exchange }: { label: string; exchange?: Exchange }) {
  const request = exchange?.request;
  return (
    <div className="min-w-0">
      <div className="border-b border-line bg-surface px-3 py-1 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">{label}</div>
      {!request ? (
        <p className="px-3 py-3 text-[12.5px] text-fg-3">{exchange?.error ? exchange.error.message : 'Not sent.'}</p>
      ) : (
        <div>
          <p className="break-all border-b border-line px-3 py-2 font-mono text-[12px] text-fg">
            <span className="mr-2 font-medium">{request.method}</span>
            {request.url}
          </p>
          <dl className="grid grid-cols-[minmax(0,34%)_minmax(0,1fr)] border-b border-line font-mono text-[12px]">
            {Object.entries(request.headers).map(([name, value]) => (
              <div key={name} className="contents">
                <dt className="break-all px-3 py-0.5 text-fg-2">{name}</dt>
                <dd className={cn('break-all px-3 py-0.5', value === '[REDACTED]' ? 'text-fg-3' : 'text-fg')}>{value}</dd>
              </div>
            ))}
          </dl>
          {request.body !== undefined ? <JsonView value={request.body} maxHeight={260} /> : request.body_text ? <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-[12px]">{request.body_text}</pre> : <p className="px-3 py-2 text-[12px] text-fg-3">No request body.</p>}
        </div>
      )}
    </div>
  );
}

function BodyPane({ step, activeDifferenceId, onSelectDifference }: { step: StepResult; activeDifferenceId?: string; onSelectDifference: (id: string) => void }) {
  const b = step.baseline;
  const c = step.candidate;
  const failed = (exchange: Exchange | undefined, label: string): ReactNode =>
    exchange?.error ? (
      <p key={label} className="px-3 py-2 text-[12.5px] text-fg-2">
        <span className="font-medium text-warn">{label} failed</span> · {exchange.error.kind} — {exchange.error.message}
      </p>
    ) : null;
  if (!b?.response || !c?.response) {
    return (
      <div className="py-2">
        {failed(b, 'Baseline')}
        {failed(c, 'Candidate')}
        {!b?.error && !c?.error ? <p className="px-3 py-4 text-[12.5px] text-fg-3">This step was not executed.</p> : null}
      </div>
    );
  }
  const rb = b.response;
  const rc = c.response;
  if (rb.truncated || rc.truncated) {
    return (
      <p className="px-3 py-5 text-[12.5px] leading-relaxed text-fg-2">
        The response bodies ({formatBytes(rb.body_bytes)} and {formatBytes(rc.body_bytes)}) are larger than <code className="font-mono text-[11.5px]">report.max_body_bytes</code> and were left out of the report. They were still compared in full; the differences above are complete.
      </p>
    );
  }
  if (rb.body !== undefined || rc.body !== undefined) {
    if (rb.body !== undefined && rc.body !== undefined) {
      return <JsonDiffView baseline={rb.body} candidate={rc.body} differences={step.differences} activeDifferenceId={activeDifferenceId} onSelectDifference={onSelectDifference} />;
    }
    // One side is JSON and the other is not: show each as it is.
    return (
      <div className="grid sm:grid-cols-2 sm:[&>*+*]:border-l sm:[&>*+*]:border-line">
        {[rb, rc].map((r, i) => (
          <div key={i} className="min-w-0">
            <div className="border-b border-line bg-surface px-3 py-1 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">{i === 0 ? 'Baseline' : 'Candidate'}</div>
            {r.body !== undefined ? <JsonView value={r.body} /> : <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-[12px]">{r.body_text ?? '(empty body)'}</pre>}
          </div>
        ))}
      </div>
    );
  }
  if (rb.body_text !== undefined || rc.body_text !== undefined) {
    return (
      <div className="grid sm:grid-cols-2 sm:[&>*+*]:border-l sm:[&>*+*]:border-line">
        {[rb, rc].map((r, i) => (
          <div key={i} className="min-w-0">
            <div className="border-b border-line bg-surface px-3 py-1 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">{i === 0 ? 'Baseline' : 'Candidate'}</div>
            <pre className="max-h-80 overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-[12px]">{r.body_text ?? '(empty body)'}</pre>
          </div>
        ))}
      </div>
    );
  }
  return (
    <p className="px-3 py-5 text-[12.5px] leading-relaxed text-fg-3">
      {rb.body_bytes === 0 && rc.body_bytes === 0 ? 'Both responses have an empty body.' : 'Response bodies are not kept for unchanged scenarios. Set report.include_unchanged_bodies to record them.'}
    </p>
  );
}

function StatusPair({ step }: { step: StepResult }) {
  const { baseline, candidate } = statusPair(step);
  if (baseline === undefined && candidate === undefined) return <span className="font-mono text-[11.5px] text-fg-3">—</span>;
  if (baseline === candidate) return <span className="tabular font-mono text-[11.5px] text-fg-2">{baseline}</span>;
  return (
    <span className="tabular font-mono text-[11.5px] text-fg">
      {baseline ?? 'error'} <span className="text-fg-3">→</span> {candidate ?? 'error'}
    </span>
  );
}

function Timeline({ scenario, selected, onSelect }: { scenario: ScenarioResult; selected: number; onSelect: (index: number) => void }) {
  let stepNumber = 0;
  return (
    <ol className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line" aria-label="Workflow steps">
      {scenario.steps.map((step, index) => {
        const line = requestLine(step);
        const label = step.phase === 'step' ? String(++stepNumber) : step.phase;
        const active = index === selected;
        return (
          <li key={`${step.phase}-${step.id}`} className="border-b border-line last:border-b-0">
            <button type="button" onClick={() => onSelect(index)} aria-current={active ? 'step' : undefined} className={cn('grid w-full grid-cols-[auto_14px_minmax(0,1fr)_auto_auto] items-center gap-2.5 px-3 py-1.5 text-left', active ? 'bg-active' : 'hover:bg-hover')}>
              <span className="tabular min-w-[14px] text-[11px] uppercase tracking-[0.06em] text-fg-3">{label}</span>
              <StatusDot tone={outcomeTone(step.outcome)} shape={outcomeShape(step.outcome)} label={OUTCOME_LABEL[step.outcome]} />
              <span className="min-w-0">
                <span className={cn('block truncate text-[12.5px]', active || step.differences.length ? 'text-fg' : 'text-fg-2')}>{step.name}</span>
                {line && `${line.method} ${line.path}` !== step.name ? (
                  <span className="block truncate font-mono text-[11px] text-fg-3">
                    {line.method} {line.path}
                  </span>
                ) : null}
              </span>
              <StatusPair step={step} />
              <span className={cn('tabular w-6 text-right font-mono text-[11px]', step.differences.length ? 'text-bad' : 'text-fg-3')}>{step.differences.length || (step.compared ? '' : '·')}</span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

export function ScenarioDetailView({ run, detail, loading, error, canReview, reviewNote, onClassify, activeDifferenceId, onActiveDifference, embedded }: ScenarioDetailProps) {
  const Title = embedded ? 'h3' : 'h1';
  const scenario = detail?.scenario;
  // Heading levels follow the outline: scenario → step (only shown when there are
  // several) → section. Embedded, the whole view sits two levels deeper.
  const multiStep = (scenario?.steps.length ?? 0) > 1;
  const StepHeading = embedded ? 'h4' : 'h2';
  const SectionHeading = multiStep ? (embedded ? 'h5' : 'h3') : StepHeading;
  const firstInteresting = useMemo(() => {
    if (!scenario) return 0;
    const withDiff = scenario.steps.findIndex((s) => s.differences.length > 0);
    if (withDiff >= 0) return withDiff;
    const notable = scenario.steps.findIndex((s) => s.outcome === 'error' || s.outcome === 'inconclusive');
    if (notable >= 0) return notable;
    const first = scenario.steps.findIndex((s) => s.phase === 'step');
    return Math.max(0, first);
  }, [scenario]);
  const [stepIndex, setStepIndex] = useState(0);
  const [tab, setTab] = useState<Tab>('body');
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());

  useEffect(() => {
    setStepIndex(firstInteresting);
    setTab('body');
    setOpen(new Set());
  }, [scenario?.id, firstInteresting]);

  // Follow the active difference to its step (keyboard navigation moves across steps).
  useEffect(() => {
    if (!scenario || !activeDifferenceId) return;
    const index = scenario.steps.findIndex((s) => s.differences.some((d) => d.id === activeDifferenceId));
    if (index >= 0 && index !== stepIndex) setStepIndex(index);
    document.querySelector(`[data-difference="${CSS.escape(activeDifferenceId)}"]`)?.scrollIntoView({ block: 'nearest' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeDifferenceId, scenario]);

  if (error) {
    return (
      <div className="p-6">
        <p className="text-[13px] text-bad">This scenario could not be loaded.</p>
        <p className="mt-1 text-[12.5px] text-fg-2">{error}</p>
      </div>
    );
  }
  if (loading || !scenario || !detail) {
    return (
      <div className="space-y-3 p-6" aria-busy="true">
        <Skeleton className="h-5 w-2/5" />
        <Skeleton className="h-3.5 w-3/5" />
        <Skeleton className="mt-6 h-28 w-full" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  const step = scenario.steps[Math.min(stepIndex, scenario.steps.length - 1)];
  const allIds = scenario.steps.flatMap((s) => s.differences.map((d) => d.id));
  const scope = `Applies only to this difference between ${shortRevision(run.baseline.revision)} → ${shortRevision(run.candidate.revision)} under configuration ${run.configFingerprint.slice(0, 14)}. A new commit or a rule change brings it back for review.`;
  const extracted = step?.extracted;
  const variableNames = extracted ? [...new Set([...Object.keys(extracted.baseline), ...Object.keys(extracted.candidate)])] : [];
  const tabs: Array<{ id: Tab; label: string; count?: number }> = [
    { id: 'body', label: 'Body' },
    { id: 'headers', label: 'Headers', count: step?.differences.filter((d) => d.location === 'header').length || undefined },
    { id: 'request', label: 'Request' },
    ...(variableNames.length ? [{ id: 'variables' as Tab, label: 'Variables', count: variableNames.length }] : []),
  ];
  const reproduce = `parity compare --filter '${scenario.id.replace(/'/g, `'\\''`)}' --seed ${run.seed}`;

  return (
    <article className="mx-auto max-w-[1180px] px-6 pb-16 pt-5">
      <header>
        <Title className="text-[16px] font-semibold leading-snug tracking-[-0.01em] text-fg">{scenario.name}</Title>
        <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-fg-2">
          <span className="inline-flex items-center gap-1.5">
            <StatusDot tone={outcomeTone(scenario.outcome)} shape={outcomeShape(scenario.outcome)} />
            {OUTCOME_LABEL[scenario.outcome]}
          </span>
          <span className="text-fg-3">·</span>
          <span>{scenario.source.kind}</span>
          {scenario.source.file ? <span className="font-mono text-[11.5px] text-fg-3">{scenario.source.file}</span> : null}
          <span className="text-fg-3">·</span>
          <span className="tabular">{formatDuration(scenario.duration_ms)}</span>
          {scenario.mutating ? <Badge outline>mutating</Badge> : null}
          {scenario.tags.map((tag) => (
            <Badge key={tag} outline>
              {tag}
            </Badge>
          ))}
        </div>
        {scenario.description ? <p className="mt-2 max-w-2xl text-[13px] leading-relaxed text-fg-2">{scenario.description}</p> : null}
      </header>

      {scenario.reason ? (
        <p className={cn('mt-4 rounded-[var(--x-radius)] border px-3 py-2 text-[13px] leading-relaxed', scenario.outcome === 'changed' ? 'border-line text-fg-2' : 'border-line bg-warn-soft text-fg')}>
          <Message text={scenario.reason} />
        </p>
      ) : null}
      {scenario.state_verified === false ? (
        <p className="mt-3 rounded-[var(--x-radius)] border border-line px-3 py-2 text-[12.5px] leading-relaxed text-fg-2">
          This scenario never reads state back after its last mutation. Matching responses do not prove matching state — add a follow-up read to verify it.
        </p>
      ) : null}

      {scenario.steps.length > 1 ? (
        <section className="mt-5" aria-label="Timeline">
          <Timeline scenario={scenario} selected={stepIndex} onSelect={setStepIndex} />
        </section>
      ) : null}

      {step ? (
        <section className="mt-5" aria-label="Selected step">
          {scenario.steps.length > 1 ? (
            <div className="mb-2 flex items-baseline justify-between gap-3">
              <StepHeading className="truncate text-[13px] font-medium text-fg">{step.name}</StepHeading>
              <StatusPair step={step} />
            </div>
          ) : null}
          {step.reason && step.reason !== scenario.reason ? <p className="mb-3 text-[12.5px] leading-relaxed text-fg-2">{step.reason}</p> : null}

          {step.differences.length > 0 ? (
            <div className="mb-4 overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
              <div className="flex items-center justify-between gap-3 border-b border-line bg-surface px-3 py-1.5">
                <SectionHeading className="text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">
                  What changed <span className="tabular ml-1 normal-case tracking-normal">{step.differences.length}</span>
                </SectionHeading>
                <div className="flex items-center gap-2 text-[11.5px] text-fg-3">
                  <span className="hidden items-center gap-1 md:flex">
                    <Kbd>[</Kbd>
                    <Kbd>]</Kbd> difference
                    {canReview ? (
                      <>
                        <span className="mx-0.5" />
                        <Kbd>1</Kbd>–<Kbd>4</Kbd> classify
                      </>
                    ) : null}
                  </span>
                  {canReview && allIds.length > 1 ? (
                    <select
                      aria-label="Classify every difference in this scenario"
                      value=""
                      onChange={(event) => {
                        if (event.target.value) onClassify(allIds, event.target.value as Classification);
                      }}
                      className="h-6 appearance-none rounded-[5px] border border-line-strong bg-raised bg-[length:9px] bg-[right_6px_center] bg-no-repeat pl-2 pr-5 text-[12px] text-fg-2"
                      style={{ backgroundImage: 'var(--x-chevron)' }}
                    >
                      <option value="">Classify all {allIds.length}…</option>
                      {CLASSIFICATIONS.map((value) => (
                        <option key={value} value={value}>
                          {CLASSIFICATION_LABEL[value]}
                        </option>
                      ))}
                    </select>
                  ) : null}
                </div>
              </div>
              <ul>
                {step.differences.map((difference) => (
                  <DifferenceRow
                    key={difference.id}
                    difference={difference}
                    review={detail.reviews[difference.id]}
                    prior={detail.prior[difference.id] ?? []}
                    open={open.has(difference.id)}
                    active={difference.id === activeDifferenceId}
                    canReview={canReview}
                    reviewNote={reviewNote}
                    scope={scope}
                    onToggle={() => {
                      onActiveDifference(difference.id);
                      setOpen((current) => {
                        const next = new Set(current);
                        if (next.has(difference.id)) next.delete(difference.id);
                        else next.add(difference.id);
                        return next;
                      });
                    }}
                    onClassify={(classification) => onClassify([difference.id], classification)}
                  />
                ))}
              </ul>
            </div>
          ) : null}

          <div className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
            <div className="flex items-center gap-0.5 border-b border-line px-1.5 py-1" role="tablist" aria-label="Exchange">
              {tabs.map((t) => (
                <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)} className={cn('flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-[12.5px]', tab === t.id ? 'bg-active text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}>
                  {t.label}
                  {t.count ? <span className="tabular text-[11px] text-fg-3">{t.count}</span> : null}
                </button>
              ))}
              <span className="ml-auto pr-1.5 font-mono text-[11px] text-fg-3">
                {step.baseline?.response ? `${step.baseline.response.duration_ms} ms · ${formatBytes(step.baseline.response.body_bytes)}` : ''}
                {step.candidate?.response ? ` → ${step.candidate.response.duration_ms} ms · ${formatBytes(step.candidate.response.body_bytes)}` : ''}
              </span>
            </div>
            {tab === 'body' ? (
              <BodyPane
                step={step}
                activeDifferenceId={activeDifferenceId}
                onSelectDifference={(id) => {
                  onActiveDifference(id);
                  setOpen((current) => new Set(current).add(id));
                }}
              />
            ) : tab === 'headers' ? (
              <HeadersTable step={step} />
            ) : tab === 'request' ? (
              <div className="grid lg:grid-cols-2 lg:[&>*+*]:border-l lg:[&>*+*]:border-line">
                <RequestPane label="Baseline request" exchange={step.baseline} />
                <RequestPane label="Candidate request" exchange={step.candidate} />
              </div>
            ) : (
              <table className="w-full table-fixed border-collapse font-mono text-[12px]">
                <thead>
                  <tr className="border-b border-line bg-surface text-left font-sans text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">
                    <th className="w-[26%] px-3 py-1.5 font-medium">Variable</th>
                    <th className="px-3 py-1.5 font-medium">Baseline context</th>
                    <th className="px-3 py-1.5 font-medium">Candidate context</th>
                  </tr>
                </thead>
                <tbody>
                  {variableNames.map((name) => (
                    <tr key={name} className="border-b border-line last:border-b-0">
                      <td className="px-3 py-1 text-fg-2">{name}</td>
                      <td className="break-all px-3 py-1 text-fg">{name in extracted!.baseline ? JSON.stringify(extracted!.baseline[name]) : <span className="italic text-fg-3">not extracted</span>}</td>
                      <td className="break-all px-3 py-1 text-fg">{name in extracted!.candidate ? JSON.stringify(extracted!.candidate[name]) : <span className="italic text-fg-3">not extracted</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          {tab === 'variables' ? <p className="mt-2 text-[12px] leading-relaxed text-fg-3">Each environment keeps its own variables. A value extracted from one side is never sent to the other; values that differ here are treated as the same identifier when they reappear in later responses.</p> : null}
        </section>
      ) : null}

      <footer className="mt-8 border-t border-line pt-3 text-[12px] text-fg-3">
        <p>
          Reproduce locally: <code className="select-all break-all font-mono text-[11.5px] text-fg-2">{reproduce}</code>
        </p>
        <p className="mt-1 break-all font-mono text-[11px]">{scenario.id}</p>
      </footer>
    </article>
  );
}
