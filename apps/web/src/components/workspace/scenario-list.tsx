'use client';

import { forwardRef, useEffect, useImperativeHandle, useMemo, useRef } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Outcome } from '@x1991/parity-report';
import { cn, fuzzyScore, Kbd, StatusDot } from '@x1991/ui';
import { OUTCOME_LABEL, OUTCOME_ORDER, outcomeShape, outcomeTone, type ScenarioRow } from './model';

export type OutcomeFilter = Outcome | 'all';
export type ReviewFilter = 'any' | 'unreviewed' | 'reviewed';

export interface ScenarioFilter {
  outcome: OutcomeFilter;
  query: string;
  review: ReviewFilter;
}

const REASON_LABEL: Record<string, string> = {
  baseline_unreachable: 'baseline unreachable',
  candidate_unreachable: 'candidate unreachable',
  both_unreachable: 'unreachable',
  timeout: 'timeout',
  gateway_error: 'gateway error',
  auth_rejected: 'auth rejected',
  rate_limited: 'rate limited',
  nondeterministic: 'nondeterministic',
  extraction_failed: 'extraction failed',
  expectation_unmet: 'expectation unmet',
  response_too_large: 'too large',
  cancelled: 'cancelled',
  mutation_blocked: 'mutations blocked',
  template_error: 'template error',
  dry_run: 'dry run',
};

/** Filters and orders scenarios: attention-worthy outcomes first, original order within an outcome. */
export function filterScenarios(rows: ScenarioRow[], filter: ScenarioFilter): ScenarioRow[] {
  const query = filter.query.trim();
  let out = rows.filter((row) => {
    if (filter.outcome !== 'all' && row.outcome !== filter.outcome) return false;
    if (filter.review === 'unreviewed' && row.review.unreviewed === 0) return false;
    if (filter.review === 'reviewed' && (row.review.total === 0 || row.review.unreviewed > 0)) return false;
    return true;
  });
  if (query) {
    out = out
      .map((row) => ({ row, score: Math.max(fuzzyScore(query, row.name), fuzzyScore(query, `${row.source.operation ?? ''} ${row.source.file ?? ''} ${row.tags.join(' ')} ${row.source.variation ?? ''}`) - 1) }))
      .filter((entry) => entry.score > -1)
      .sort((a, b) => b.score - a.score)
      .map((entry) => entry.row);
    return out;
  }
  if (filter.outcome === 'all') {
    const rank = new Map(OUTCOME_ORDER.map((o, i) => [o, i]));
    out = out
      .map((row, index) => ({ row, index }))
      .sort((a, b) => rank.get(a.row.outcome)! - rank.get(b.row.outcome)! || a.index - b.index)
      .map((entry) => entry.row);
  }
  return out;
}

export function outcomeCounts(rows: ScenarioRow[]): Record<OutcomeFilter, number> {
  const counts: Record<OutcomeFilter, number> = { all: rows.length, changed: 0, error: 0, inconclusive: 0, skipped: 0, unchanged: 0 };
  for (const row of rows) counts[row.outcome] += 1;
  return counts;
}

export interface ScenarioListHandle {
  focusSearch(): void;
  scrollTo(id: string): void;
}

interface Props {
  rows: ScenarioRow[];
  visible: ScenarioRow[];
  filter: ScenarioFilter;
  onFilter: (next: ScenarioFilter) => void;
  selectedId?: string;
  onSelect: (id: string) => void;
}

const ROW_HEIGHT = 32;

export const ScenarioList = forwardRef<ScenarioListHandle, Props>(function ScenarioList({ rows, visible, filter, onFilter, selectedId, onSelect }, ref) {
  const parent = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const counts = useMemo(() => outcomeCounts(rows), [rows]);
  const virtualizer = useVirtualizer({ count: visible.length, getScrollElement: () => parent.current, estimateSize: () => ROW_HEIGHT, overscan: 16 });

  useImperativeHandle(ref, () => ({
    focusSearch: () => search.current?.focus(),
    scrollTo: (id: string) => {
      const index = visible.findIndex((row) => row.id === id);
      if (index >= 0) virtualizer.scrollToIndex(index, { align: 'auto' });
    },
  }));

  // Keep the selection in view when it changes from the keyboard.
  useEffect(() => {
    if (!selectedId) return;
    const index = visible.findIndex((row) => row.id === selectedId);
    if (index >= 0) virtualizer.scrollToIndex(index, { align: 'auto' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId]);

  const tabs: OutcomeFilter[] = ['changed', 'error', 'inconclusive', 'unchanged', 'skipped', 'all'];
  const reviewable = rows.some((row) => row.review.total > 0);

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="border-b border-line p-2">
        <div className="relative">
          <input
            ref={search}
            value={filter.query}
            onChange={(event) => onFilter({ ...filter, query: event.target.value })}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.currentTarget.blur();
                if (filter.query) onFilter({ ...filter, query: '' });
              }
            }}
            placeholder="Filter scenarios"
            aria-label="Filter scenarios"
            spellCheck={false}
            className="h-7 w-full rounded-[var(--x-radius)] border border-line bg-raised pl-2.5 pr-8 text-[12.5px] text-fg placeholder:text-fg-3 focus:border-fg-3 focus:outline-none"
          />
          <Kbd className="absolute right-1.5 top-1/2 -translate-y-1/2">/</Kbd>
        </div>
        <div className="mt-2 flex flex-wrap gap-x-0.5 gap-y-1" role="tablist" aria-label="Outcome">
          {tabs.map((tab) => {
            if (tab !== 'all' && tab !== filter.outcome && counts[tab] === 0) return null;
            const active = filter.outcome === tab;
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => onFilter({ ...filter, outcome: tab })}
                className={cn('flex h-6 items-center gap-1.5 rounded-[5px] px-1.5 text-[12px]', active ? 'bg-active text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
              >
                {tab === 'all' ? 'All' : OUTCOME_LABEL[tab]}
                <span className={cn('tabular text-[11px]', active ? 'text-fg-2' : 'text-fg-3')}>{counts[tab].toLocaleString('en')}</span>
              </button>
            );
          })}
        </div>
        {reviewable ? (
          <div className="mt-1.5 flex items-center gap-0.5 text-[11.5px] text-fg-3">
            <span className="mr-1">Review</span>
            {(['any', 'unreviewed', 'reviewed'] as ReviewFilter[]).map((value) => (
              <button
                key={value}
                type="button"
                aria-pressed={filter.review === value}
                onClick={() => onFilter({ ...filter, review: value })}
                className={cn('h-5 rounded-[4px] px-1.5', filter.review === value ? 'bg-active text-fg' : 'hover:bg-hover hover:text-fg-2')}
              >
                {value === 'any' ? 'Any' : value === 'unreviewed' ? 'Needs review' : 'Reviewed'}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div ref={parent} className="min-h-0 flex-1 overflow-auto" role="listbox" aria-label="Scenarios" tabIndex={-1}>
        {visible.length === 0 ? (
          <div className="px-4 py-10 text-[12.5px] leading-relaxed text-fg-3">
            {rows.length === 0 ? 'This run contains no scenarios.' : filter.query ? `No scenario matches “${filter.query}”.` : `No ${filter.outcome === 'all' ? '' : OUTCOME_LABEL[filter.outcome as Outcome].toLowerCase() + ' '}scenarios${filter.review !== 'any' ? ' with that review state' : ''}.`}
            {rows.length > 0 ? (
              <button type="button" className="x-link ml-1 text-fg-2" onClick={() => onFilter({ outcome: 'all', query: '', review: 'any' })}>
                Clear filters
              </button>
            ) : null}
          </div>
        ) : (
          <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
            {virtualizer.getVirtualItems().map((virtual) => {
              const row = visible[virtual.index]!;
              const selected = row.id === selectedId;
              const reviewed = row.review.total > 0 && row.review.unreviewed === 0;
              return (
                <button
                  key={row.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  onClick={() => onSelect(row.id)}
                  title={row.name}
                  style={{ position: 'absolute', top: 0, left: 0, right: 0, height: ROW_HEIGHT, transform: `translateY(${virtual.start}px)` }}
                  className={cn('flex items-center gap-2 border-b border-line px-3 text-left text-[12.5px]', selected ? 'bg-active text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}
                >
                  <StatusDot tone={outcomeTone(row.outcome)} shape={outcomeShape(row.outcome)} label={OUTCOME_LABEL[row.outcome]} />
                  <span className={cn('min-w-0 flex-1 truncate', (row.outcome === 'changed' || selected) && 'text-fg')}>{row.name}</span>
                  {row.outcome === 'changed' ? (
                    <span className={cn('tabular shrink-0 font-mono text-[11px]', reviewed ? 'text-fg-3' : 'text-bad')} title={reviewed ? 'All differences reviewed' : `${row.review.unreviewed} of ${row.review.total} differences need review`}>
                      {reviewed ? '✓' : row.differences}
                    </span>
                  ) : row.reasonCode ? (
                    <span className="shrink-0 text-[11px] text-fg-3">{REASON_LABEL[row.reasonCode] ?? row.reasonCode}</span>
                  ) : null}
                </button>
              );
            })}
          </div>
        )}
      </div>
      <div className="flex items-center justify-between border-t border-line px-3 py-1.5 text-[11.5px] text-fg-3">
        <span className="tabular">
          {visible.length.toLocaleString('en')} of {rows.length.toLocaleString('en')}
        </span>
        <span className="flex items-center gap-1">
          <Kbd>j</Kbd>
          <Kbd>k</Kbd> move
        </span>
      </div>
    </div>
  );
});
