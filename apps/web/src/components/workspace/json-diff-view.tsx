'use client';

import { useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import type { Difference, Json } from '@x1991/parity-report';
import { cn } from '@x1991/ui';
import { buildRows, countMarks, foldRows, type Cell, type Mark, type Row } from './json-diff';

const ROW_HEIGHT = 22;

const TOKEN: Record<Cell['type'], string> = {
  string: 'text-fg',
  number: 'text-fg tabular',
  literal: 'text-fg-2 italic',
  punct: 'text-fg-3',
};

function CellView({ cell, tone }: { cell: Cell | null; tone: string }) {
  if (!cell) {
    return <div role="cell" className="h-full bg-[repeating-linear-gradient(135deg,transparent_0_5px,var(--x-hover)_5px_6px)]" />;
  }
  const full = `${cell.name !== undefined ? `${JSON.stringify(cell.name)}: ` : ''}${cell.text}`;
  return (
    <div role="cell" className={cn('flex h-full items-center overflow-hidden whitespace-pre pr-3', tone)} style={{ paddingLeft: 12 + cell.indent * 14 }} title={full.length > 60 ? full : undefined}>
      <span className="truncate">
        {cell.name !== undefined ? (
          <>
            <span className="text-fg-2">{JSON.stringify(cell.name)}</span>
            <span className="text-fg-3">: </span>
          </>
        ) : null}
        <span className={TOKEN[cell.type]}>{cell.text}</span>
        {cell.comma ? <span className="text-fg-3">,</span> : null}
      </span>
    </div>
  );
}

// Tints name the side a value belongs to (ink for the baseline, violet for the candidate).
// They deliberately do not use the red/green of a code diff: a candidate value is not
// correct because it is new, and a baseline value is not wrong because it is gone.
const LEFT_TONE: Record<Mark, string> = { same: '', changed: 'bg-[var(--x-side-baseline)]', removed: 'bg-[var(--x-side-baseline)]', added: '', excluded: '' };
const RIGHT_TONE: Record<Mark, string> = { same: '', changed: 'bg-[var(--x-side-candidate)]', removed: '', added: 'bg-[var(--x-side-candidate)]', excluded: '' };
const GUTTER: Record<Mark, { glyph: string; className: string; title?: string }> = {
  same: { glyph: '', className: '' },
  changed: { glyph: '~', className: 'text-fg-2' },
  removed: { glyph: '−', className: 'text-fg-2' },
  added: { glyph: '+', className: 'text-accent' },
  excluded: { glyph: '≈', className: 'text-fg-3', title: 'These values differ, but the comparison rules exclude this location (ignored path, correlated identifier or tolerance).' },
};

/** Spoken equivalent of the gutter glyph. */
const ROW_LABEL: Record<Mark, string | undefined> = {
  same: undefined,
  changed: 'Changed',
  removed: 'Only in baseline',
  added: 'Only in candidate',
  excluded: 'Differs, excluded by rules',
};

export interface JsonDiffViewProps {
  baseline: Json | undefined;
  candidate: Json | undefined;
  differences: Difference[];
  activeDifferenceId?: string;
  onSelectDifference?: (id: string) => void;
  /** Maximum height of the scroll area in pixels. */
  maxHeight?: number;
}

/**
 * Side-by-side JSON with the engine's differences highlighted. Lines are
 * aligned, long unchanged runs fold away, and rendering is virtualised so a
 * response with tens of thousands of lines scrolls as easily as a small one.
 */
export function JsonDiffView({ baseline, candidate, differences, activeDifferenceId, onSelectDifference, maxHeight = 640 }: JsonDiffViewProps) {
  const rows = useMemo(() => buildRows(baseline, candidate, differences), [baseline, candidate, differences]);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  const [showAll, setShowAll] = useState(false);
  const items = useMemo(() => (showAll ? rows.map((row, index) => ({ kind: 'row' as const, row, index })) : foldRows(rows, expanded, 1, 3)), [rows, expanded, showAll]);
  const marks = useMemo(() => countMarks(rows), [rows]);
  const parent = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: items.length, getScrollElement: () => parent.current, estimateSize: () => ROW_HEIGHT, overscan: 24 });

  if (rows.length === 0) {
    return <p className="px-3 py-6 text-[12.5px] text-fg-3">Neither response has a JSON body.</p>;
  }

  const height = Math.min(maxHeight, items.length * ROW_HEIGHT + 2);
  const hasFolds = !showAll && items.some((item) => item.kind === 'fold');

  return (
    <div className="font-mono text-[12.5px] leading-[22px]">
      <div className="grid grid-cols-[22px_minmax(0,1fr)_22px_minmax(0,1fr)] font-sans text-[12px] text-fg-2">
        <span />
        <span className="py-2 pl-3">
          <span className="x-side">Baseline</span>
        </span>
        <span className="border-l border-line" />
        <span className="flex items-center justify-between py-2 pl-3 pr-2">
          <span className="x-side" data-side="candidate">
            Candidate
          </span>
          <span className="flex items-center gap-2.5 text-[11.5px]">
            {marks.excluded > 0 ? (
              <span title={GUTTER.excluded.title} className="hidden whitespace-nowrap text-fg-3 @[560px]:inline">
                ≈ {marks.excluded} excluded
              </span>
            ) : null}
            {hasFolds || showAll ? (
              <button type="button" className="whitespace-nowrap rounded-[4px] px-1 text-fg-2 hover:bg-hover hover:text-fg" onClick={() => setShowAll((v) => !v)}>
                {showAll ? 'Fold unchanged' : 'Show all'}
              </button>
            ) : null}
          </span>
        </span>
      </div>
      <div ref={parent} className="overflow-auto" style={{ height }} role="table" aria-label="Side-by-side response bodies">
        <div role="rowgroup" style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {virtualizer.getVirtualItems().map((virtual) => {
            const item = items[virtual.index]!;
            const style = { position: 'absolute' as const, top: 0, left: 0, right: 0, height: ROW_HEIGHT, transform: `translateY(${virtual.start}px)` };
            if (item.kind === 'fold') {
              return (
                <div key={`fold-${item.id}`} role="row" style={style} className="flex">
                  <div role="cell" className="flex min-w-0 flex-1">
                    <button
                      type="button"
                      onClick={() => setExpanded((current) => new Set(current).add(item.id))}
                      className="flex min-w-0 flex-1 items-center gap-2 pl-[34px] text-left font-sans text-[11.5px] text-fg-3 hover:bg-hover hover:text-fg-2"
                    >
                      <span aria-hidden>⋯</span>
                      {item.count} unchanged {item.count === 1 ? 'line' : 'lines'}
                    </button>
                  </div>
                </div>
              );
            }
            return <RowView key={item.index} row={item.row} style={style} active={!!item.row.differenceId && item.row.differenceId === activeDifferenceId} onSelect={onSelectDifference} />;
          })}
        </div>
      </div>
    </div>
  );
}

function RowView({ row, style, active, onSelect }: { row: Row; style: React.CSSProperties; active: boolean; onSelect?: (id: string) => void }) {
  const gutter = GUTTER[row.mark];
  const clickable = row.differenceId && onSelect;
  return (
    <div
      role="row"
      aria-label={ROW_LABEL[row.mark]}
      style={style}
      data-mark={row.mark}
      onClick={clickable ? () => onSelect!(row.differenceId!) : undefined}
      className={cn('grid grid-cols-[22px_minmax(0,1fr)_22px_minmax(0,1fr)]', clickable && 'hover:brightness-[0.97] dark:hover:brightness-125', active && 'shadow-[inset_2px_0_0_var(--x-accent)]')}
    >
      <span className={cn('select-none text-center', row.left ? LEFT_TONE[row.mark] : '', gutter.className)} title={gutter.title} aria-hidden>
        {row.left ? gutter.glyph : ''}
      </span>
      <CellView cell={row.left} tone={LEFT_TONE[row.mark]} />
      <span className={cn('select-none border-l border-line text-center', row.right ? RIGHT_TONE[row.mark] : '', gutter.className)} title={gutter.title} aria-hidden>
        {row.right ? gutter.glyph : ''}
      </span>
      <CellView cell={row.right} tone={RIGHT_TONE[row.mark]} />
    </div>
  );
}

/** A single document, highlighted with the same palette (used for request bodies and values). */
export function JsonView({ value, maxHeight = 320 }: { value: Json; maxHeight?: number }) {
  const rows = useMemo(() => buildRows(value, value, []), [value]);
  const parent = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({ count: rows.length, getScrollElement: () => parent.current, estimateSize: () => ROW_HEIGHT, overscan: 24 });
  return (
    <div ref={parent} className="overflow-auto font-mono text-[12.5px] leading-[22px]" style={{ height: Math.min(maxHeight, rows.length * ROW_HEIGHT + 2) }}>
      <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
        {virtualizer.getVirtualItems().map((virtual) => (
          <div key={virtual.index} style={{ position: 'absolute', top: 0, left: 0, right: 0, height: ROW_HEIGHT, transform: `translateY(${virtual.start}px)` }}>
            <CellView cell={rows[virtual.index]!.left} tone="" />
          </div>
        ))}
      </div>
    </div>
  );
}
