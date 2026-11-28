'use client';

import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Difference, Exchange, Json, ScenarioResult, StepResult } from '@x1991/parity-report';
import { cn, Skeleton, StatusDot } from '@x1991/ui';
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
  if (b && !c) return { text: '−', className: 'text-fg-2', label: 'Removed' };
  if (!b && c) return { text: '+', className: 'text-accent', label: 'Added' };
  return { text: '~', className: 'text-fg-2', label: 'Changed' };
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

function ValueBlock({ label, value, present, redacted, side }: { label: string; value: Json | undefined; present: boolean; redacted?: boolean; side?: 'candidate' }) {
  return (
    <div className="min-w-0">
      <div className="px-3 pt-2 text-[12px] text-fg-2">
        <span className="x-side" data-side={side}>
          {label}
        </span>
      </div>
      {!present ? (
        <p className="px-3 py-2 text-[12px] italic text-fg-3">not present</p>
      ) : redacted ? (
        <p className="px-3 py-2 font-mono text-[12px] text-fg-3">[REDACTED]</p>
      ) : typeof value === 'object' && value !== null ? (
        <JsonView value={value} maxHeight={220} />
      ) : (
        <pre className="overflow-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-[12.5px] text-fg">{JSON.stringify(value)}</pre>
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
      <span className="text-fg">{CLASSIFICATION_LABEL[latest.classification]}</span>
      <span>
        {latest.by ? `by ${latest.by} ` : ''}
        for <span className="font-mono text-[11.5px]">{shortRevision(latest.baselineRevision)} → {shortRevision(latest.candidateRevision)}</span>
        {latest.sameConfig ? '' : ', under a different comparison configuration'}
        {latest.at ? ` · ${absoluteTime(latest.at)}` : ''}.
      </span>
      {canReview ? (
        <button type="button" className="x-link text-fg" onClick={() => onApply(latest.classification)}>
          Apply the same here
        </button>
      ) : null}
    </p>
  );
}

const REVIEW_ACTIONS: Array<{ value: Classification; label: string; key: string }> = [
  { value: 'regression', label: 'Regression', key: '2' },
  { value: 'intentional', label: 'Intentional', key: '3' },
  { value: 'nondeterministic', label: 'Nondeterministic', key: '4' },
];

function DifferenceRow({ difference, review, prior, open, active, canReview, reviewNote, scope, others, onToggle, onClassify, onClassifyAll }: { difference: Difference; review?: ReviewEntry; prior: PriorHint[]; open: boolean; active: boolean; canReview: boolean; reviewNote?: string; scope: string; others: number; onToggle: () => void; onClassify: (c: Classification) => void; onClassifyAll: (c: Classification) => void }) {
  const g = glyph(difference);
  const classification = review?.classification ?? 'unreviewed';
  return (
    <li data-difference={difference.id} className={cn('rounded-[var(--x-radius)]', (active || open) && 'bg-selected')}>
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-start gap-2 px-2.5 py-1.5 text-left">
        <span className={cn('mt-px w-3 shrink-0 text-center font-mono text-[12px]', g.className)} role="img" aria-label={g.label}>
          {g.text}
        </span>
        <span className="min-w-0 flex-1">
          {difference.message.includes(`\`${difference.path}\``) ? null : <span className="mb-0.5 block break-all font-mono text-[11.5px] text-fg-3">{where(difference)}</span>}
          <span className="block text-[13px] leading-relaxed text-fg">
            <Message text={difference.message} />
          </span>
          {difference.nondeterministic || difference.redacted ? (
            <span className="mt-0.5 block text-[12px] text-fg-3">{[difference.nondeterministic ? 'Varies between baseline runs' : null, difference.redacted ? 'Values redacted' : null].filter(Boolean).join(' · ')}</span>
          ) : null}
        </span>
        {classification === 'unreviewed' ? null : <span className={cn('shrink-0 pt-0.5 text-[12px]', classification === 'regression' ? 'text-bad' : 'text-fg-2')}>{CLASSIFICATION_LABEL[classification]}</span>}
      </button>
      {open ? (
        <div className="space-y-2.5 px-2.5 pb-3 pl-[30px]">
          {canReview ? (
            <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Review this difference">
              {REVIEW_ACTIONS.map((action) => (
                <button
                  key={action.value}
                  type="button"
                  aria-pressed={classification === action.value}
                  title={`${action.label} (${action.key})`}
                  onClick={() => onClassify(classification === action.value ? 'unreviewed' : action.value)}
                  className={cn('h-6 rounded-[5px] border px-2 text-[12px]', classification === action.value ? 'border-accent bg-raised text-fg' : 'border-line-strong bg-raised text-fg-2 hover:text-fg')}
                >
                  {action.label}
                </button>
              ))}
              {classification !== 'unreviewed' && others > 0 ? (
                <button type="button" className="x-link ml-1.5 text-[12px] text-fg-2" onClick={() => onClassifyAll(classification)}>
                  Apply to all {others + 1}
                </button>
              ) : null}
            </div>
          ) : reviewNote ? (
            <p className="text-[12px] text-fg-3">{reviewNote}</p>
          ) : null}
          {difference.location !== 'assertion' ? (
            <div className="grid overflow-hidden rounded-[var(--x-radius)] bg-raised sm:grid-cols-2 sm:[&>*+*]:border-l sm:[&>*+*]:border-line">
              <ValueBlock label="Baseline" value={difference.baseline} present={'baseline' in difference && has(difference.baseline)} redacted={difference.redacted} />
              <ValueBlock label="Candidate" side="candidate" value={difference.candidate} present={'candidate' in difference && has(difference.candidate)} redacted={difference.redacted} />
            </div>
          ) : null}
          <PriorHints hints={prior} canReview={canReview} onApply={onClassify} />
          {review && review.classification !== 'unreviewed' ? (
            <p className="text-[12px] text-fg-3" title={scope}>
              {review.by ? `By ${review.by}` : 'Classified'}
              {review.at ? ` · ${absoluteTime(review.at)}` : ''}
            </p>
          ) : null}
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
        <tr className="text-left font-sans text-[12px] text-fg-2">
          <th className="w-[26%] px-3 py-2 font-normal">Header</th>
          <th className="px-3 py-2 font-normal"><span className="x-side">Baseline</span></th>
          <th className="px-3 py-2 font-normal"><span className="x-side" data-side="candidate">Candidate</span></th>
        </tr>
      </thead>
      <tbody>
        {names.map((name) => {
          const differs = b[name] !== c[name];
          const isReported = reported.has(name);
          return (
            <tr key={name} className={cn(isReported && 'bg-warn-soft')}>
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
      <div className="px-3 pt-2 text-[12px] text-fg-2">{label}</div>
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
  if (rb.withheld || rc.withheld) {
    return (
      <p className="px-3 py-5 text-[12.5px] leading-relaxed text-fg-2">
        Response bodies were not uploaded; they are in the report on the machine that ran the comparison. The differences above are complete. To upload bodies, run with <code className="font-mono text-[11.5px]">--upload-data full</code>.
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
            <div className="px-3 pt-2 text-[12px] text-fg-2"><span className="x-side" data-side={i === 0 ? undefined : 'candidate'}>{i === 0 ? 'Baseline' : 'Candidate'}</span></div>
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
            <div className="px-3 pt-2 text-[12px] text-fg-2"><span className="x-side" data-side={i === 0 ? undefined : 'candidate'}>{i === 0 ? 'Baseline' : 'Candidate'}</span></div>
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

function StepRow({ step, label, active, onClick, expandable, expanded }: { step: StepResult; label: string; active: boolean; onClick: () => void; expandable?: boolean; expanded?: boolean }) {
  const line = requestLine(step);
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={!expandable && active ? 'step' : undefined}
      aria-expanded={expandable ? expanded : undefined}
      className={cn('grid w-full grid-cols-[auto_14px_minmax(0,1fr)_auto_auto] items-center gap-2.5 rounded-[var(--x-radius)] px-2.5 py-1.5 text-left', active && !expandable ? 'bg-selected' : 'hover:bg-hover')}
    >
      <span className="tabular min-w-[14px] text-[11.5px] text-fg-3">{label}</span>
      <StatusDot tone={outcomeTone(step.outcome)} shape={outcomeShape(step.outcome)} label={OUTCOME_LABEL[step.outcome]} />
      <span className="flex min-w-0 items-baseline gap-2.5">
        <span className={cn('truncate text-[13px]', active || step.differences.length ? 'text-fg' : 'text-fg-2')}>{step.name}</span>
        {line && `${line.method} ${line.path}` !== step.name ? (
          <span className="hidden truncate font-mono text-[11.5px] text-fg-3 sm:block">
            {line.method} {line.path}
          </span>
        ) : null}
      </span>
      <StatusPair step={step} />
      {expandable ? (
        <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn('text-fg-3 transition-transform duration-[var(--x-fast)]', expanded && 'rotate-180')}>
          <path d="M2 3.75 5 6.75l3-3" />
        </svg>
      ) : (
        <span className={cn('tabular w-4 text-right font-mono text-[11px]', step.differences.length ? 'text-bad' : 'text-fg-3')}>{step.differences.length || (step.compared ? '' : '·')}</span>
      )}
    </button>
  );
}

/**
 * The workflow. Closed, it is one line: the step being shown. Opened, every
 * step; choosing one closes it again.
 */
function Steps({ scenario, selected, onSelect }: { scenario: ScenarioResult; selected: number; onSelect: (index: number) => void }) {
  const [expanded, setExpanded] = useState(false);
  useEffect(() => setExpanded(false), [scenario.id]);
  let stepNumber = 0;
  const labels = scenario.steps.map((step) => (step.phase === 'step' ? String(++stepNumber) : step.phase));
  const total = stepNumber;
  const current = scenario.steps[selected]!;
  if (!expanded) {
    return <StepRow step={current} label={current.phase === 'step' ? `${labels[selected]}/${total}` : labels[selected]!} active onClick={() => setExpanded(true)} expandable expanded={false} />;
  }
  return (
    <ol aria-label="Workflow steps">
      {scenario.steps.map((step, index) => (
        <li key={`${step.phase}-${step.id}`}>
          <StepRow
            step={step}
            label={labels[index]!}
            active={index === selected}
            onClick={() => {
              onSelect(index);
              setExpanded(false);
            }}
          />
        </li>
      ))}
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

  const differences = step?.differences ?? [];
  const facts = [scenario.source.kind, formatDuration(scenario.duration_ms), scenario.mutating ? 'mutating' : null, ...scenario.tags].filter(Boolean).join(' · ');

  return (
    <article className="px-6 pb-12 pt-4">
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5">
        <Title className="text-[15px] font-medium leading-snug tracking-[-0.01em] text-fg">{scenario.name}</Title>
        {scenario.source.file ? <span className="font-mono text-[11.5px] text-fg-3">{scenario.source.file}</span> : null}
      </header>

      {scenario.reason ? (
        <p className={cn('mt-3 rounded-[var(--x-radius)] px-3 py-2 text-[13px] leading-relaxed', scenario.outcome === 'changed' ? 'bg-hover text-fg-2' : 'bg-warn-soft text-fg')}>
          <Message text={scenario.reason} />
        </p>
      ) : null}
      {scenario.matched === 'unexpected_error' ? (
        <p className="mt-3 rounded-[var(--x-radius)] bg-warn-soft px-3 py-2 text-[12.5px] leading-relaxed text-fg">Both environments returned the same error, and nothing declared an error as expected. The responses match, but the behaviour behind the error was not exercised.</p>
      ) : null}
      {scenario.noise_check === 'not_run_mutating' || scenario.noise_check === 'failed' ? (
        <p className="mt-3 rounded-[var(--x-radius)] bg-hover px-3 py-2 text-[12.5px] leading-relaxed text-fg-2">
          {scenario.noise_check === 'failed' ? 'The nondeterminism check could not be completed for this scenario.' : 'Not checked for nondeterminism: this scenario makes mutating requests.'}
        </p>
      ) : null}
      {scenario.state_verified === false ? (
        <p className="mt-3 rounded-[var(--x-radius)] bg-warn-soft px-3 py-2 text-[12.5px] leading-relaxed text-fg">No read follows the last mutation, so matching responses do not prove matching state.</p>
      ) : null}

      {scenario.steps.length > 1 ? (
        <section className="-mx-2.5 mt-3" aria-label="Workflow">
          <Steps scenario={scenario} selected={stepIndex} onSelect={setStepIndex} />
        </section>
      ) : null}

      {step ? (
        <section className="mt-3 grid gap-x-6 gap-y-3 @[1040px]:grid-cols-[minmax(0,1fr)_300px]" aria-label="Selected step">
          {scenario.steps.length > 1 ? <StepHeading className="sr-only">{step.name}</StepHeading> : null}
          {step.reason && step.reason !== scenario.reason ? <p className="text-[12.5px] leading-relaxed text-fg-2 @[1040px]:col-span-2">{step.reason}</p> : null}

          {differences.length > 0 ? (
            <div className="-mx-2.5 @[1040px]:order-2 @[1040px]:mx-0">
              <SectionHeading className="px-2.5 pb-1 text-[12px] font-normal text-fg-3">
                {differences.length} {differences.length === 1 ? 'difference' : 'differences'}
              </SectionHeading>
              <ul>
                {differences.map((difference) => (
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
                    others={allIds.length - 1}
                    onToggle={() => {
                      onActiveDifference(difference.id);
                      setOpen((current) => (current.has(difference.id) ? new Set() : new Set([difference.id])));
                    }}
                    onClassify={(classification) => onClassify([difference.id], classification)}
                    onClassifyAll={(classification) => onClassify(allIds, classification)}
                  />
                ))}
              </ul>
            </div>
          ) : null}

          <div className="min-w-0 overflow-hidden rounded-[var(--x-radius-lg)] bg-raised shadow-[0_0_0_1px_var(--x-line)] @[1040px]:order-1">
            <div className="flex items-center gap-0.5 px-1.5 pt-1.5" role="tablist" aria-label="Exchange">
              {tabs.map((t) => (
                <button key={t.id} type="button" role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)} className={cn('flex h-6 items-center gap-1.5 rounded-[5px] px-2 text-[12.5px]', tab === t.id ? 'bg-selected text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}>
                  {t.label}
                  {t.count ? <span className="tabular text-[11px] text-fg-3">{t.count}</span> : null}
                </button>
              ))}
            </div>
            {tab === 'body' ? (
              <BodyPane
                step={step}
                activeDifferenceId={activeDifferenceId}
                onSelectDifference={(id) => {
                  onActiveDifference(id);
                  setOpen(new Set([id]));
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
                  <tr className="text-left font-sans text-[12px] text-fg-2">
                    <th className="w-[26%] px-3 py-2 font-normal">Variable</th>
                    <th className="px-3 py-2 font-normal"><span className="x-side">Baseline</span></th>
                    <th className="px-3 py-2 font-normal"><span className="x-side" data-side="candidate">Candidate</span></th>
                  </tr>
                </thead>
                <tbody>
                  {variableNames.map((name) => (
                    <tr key={name}>
                      <td className="px-3 py-1 text-fg-2">{name}</td>
                      <td className="break-all px-3 py-1 text-fg">{name in extracted!.baseline ? JSON.stringify(extracted!.baseline[name]) : <span className="italic text-fg-3">not extracted</span>}</td>
                      <td className="break-all px-3 py-1 text-fg">{name in extracted!.candidate ? JSON.stringify(extracted!.candidate[name]) : <span className="italic text-fg-3">not extracted</span>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </section>
      ) : null}

      <details className="mt-6 text-[12px] text-fg-3">
        <summary className="inline-flex h-6 cursor-default items-center rounded-[5px] px-1.5 -ml-1.5 hover:bg-hover hover:text-fg-2">Scenario details</summary>
        <div className="mt-2 space-y-1.5 leading-relaxed">
          {scenario.description ? <p className="max-w-2xl text-fg-2">{scenario.description}</p> : null}
          <p>{facts}</p>
          {step?.baseline?.response && step?.candidate?.response ? (
            <p className="font-mono text-[11.5px]">
              {step.baseline.response.duration_ms} ms · {formatBytes(step.baseline.response.body_bytes)} → {step.candidate.response.duration_ms} ms · {formatBytes(step.candidate.response.body_bytes)}
            </p>
          ) : null}
          <p>{scope}</p>
          <p>
            Reproduce: <code className="select-all break-all font-mono text-[11.5px] text-fg-2">{reproduce}</code>
          </p>
          <p className="break-all font-mono text-[11px]">{scenario.id}</p>
        </div>
      </details>
    </article>
  );
}
