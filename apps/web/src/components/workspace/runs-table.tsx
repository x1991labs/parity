'use client';

import Link from 'next/link';
import { useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import { cn, StatusDot } from '@x1991/ui';
import { absoluteTime, formatDuration, relativeTime, runTitle, shortRevision, type RunMeta } from './model';

const ROW = 44;

function Counts({ run }: { run: RunMeta }) {
  const s = run.summary;
  const part = (n: number, label: string, tone: string) => (n > 0 ? <span className={tone}>{n.toLocaleString('en')} {label}</span> : null);
  const parts = [part(s.changed, 'changed', 'text-bad'), part(s.errors, s.errors === 1 ? 'error' : 'errors', 'text-warn'), part(s.inconclusive, 'inconclusive', 'text-fg-2')].filter(Boolean);
  return (
    <span className="tabular flex flex-wrap items-center gap-x-2.5 text-[12px]">
      {parts.length === 0 ? <span className="text-fg-3">no changes</span> : parts.map((p, i) => <span key={i}>{p}</span>)}
      <span className="text-fg-3">{s.unchanged.toLocaleString('en')} unchanged</span>
    </span>
  );
}

/** Chronological run history. Virtualised, so a long history costs nothing to scroll. */
export function RunsTable({ runs, hrefFor, maxHeight }: { runs: RunMeta[]; hrefFor: (run: RunMeta) => string; maxHeight?: number }) {
  const parent = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: runs.length, getScrollElement: () => parent.current, estimateSize: () => ROW, overscan: 12 });
  return (
    <div className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
      <div className="hidden grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.6fr)_72px_96px] gap-4 border-b border-line bg-surface px-3.5 py-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3 md:grid">
        <span>Run</span>
        <span>Baseline → candidate</span>
        <span>Result</span>
        <span className="text-right">Duration</span>
        <span className="text-right">Started</span>
      </div>
      <div ref={parent} className="overflow-auto" style={{ maxHeight: maxHeight ?? Math.min(runs.length * ROW, 12 * ROW) }}>
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualizer.getVirtualItems().map((virtual) => {
            const run = runs[virtual.index]!;
            const tone = run.verdict === 'pass' ? 'ok' : run.summary.changed > 0 ? 'bad' : 'warn';
            return (
              <Link
                key={run.id}
                href={hrefFor(run)}
                style={{ position: 'absolute', top: 0, left: 0, right: 0, height: ROW, transform: `translateY(${virtual.start}px)` }}
                className={cn('grid grid-cols-[minmax(0,1fr)_auto] items-center gap-4 border-b border-line px-3.5 hover:bg-hover md:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1.6fr)_72px_96px]')}
              >
                <span className="flex min-w-0 items-center gap-2.5">
                  <StatusDot tone={tone} label={run.verdict === 'pass' ? 'Passed' : 'Failed'} />
                  <span className="min-w-0">
                    <span className="block truncate text-[13px] text-fg">{runTitle(run)}</span>
                    {run.pullRequest && run.ref ? <span className="block truncate font-mono text-[11px] text-fg-3">{run.ref.replace(/^refs\/heads\//, '')}</span> : null}
                  </span>
                </span>
                <span className="hidden font-mono text-[11.5px] text-fg-2 md:block">
                  {shortRevision(run.baseline.revision)} <span className="text-fg-3">→</span> {shortRevision(run.candidate.revision)}
                </span>
                <span className="hidden md:block">
                  <Counts run={run} />
                </span>
                <span className="tabular hidden text-right text-[12px] text-fg-2 md:block">{formatDuration(run.durationMs)}</span>
                <time className="tabular text-right text-[12px] text-fg-3" dateTime={run.startedAt} title={absoluteTime(run.startedAt)} suppressHydrationWarning>
                  {relativeTime(run.startedAt)}
                </time>
              </Link>
            );
          })}
        </div>
      </div>
    </div>
  );
}
