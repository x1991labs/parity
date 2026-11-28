'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Badge, cn, Kbd, StatusDot, useHotkeys, useToast } from '@x1991/ui';
import { ScenarioDetailView } from './scenario-detail';
import { filterScenarios, ScenarioList, type ScenarioFilter, type ScenarioListHandle } from './scenario-list';
import {
  absoluteTime,
  allDifferences,
  CLASSIFICATION_LABEL,
  CLASSIFICATIONS,
  commitUrl,
  compareUrl,
  formatDuration,
  pullRequestUrl,
  relativeTime,
  rollup,
  runHeadline,
  shortRevision,
  type Classification,
  type ReviewEntry,
  type RunMeta,
  type RunSource,
  type ScenarioDetail,
  type ScenarioRow,
} from './model';

function Revision({ repository, revision }: { repository?: string; revision?: string }) {
  const href = commitUrl(repository, revision);
  const text = shortRevision(revision);
  return href ? (
    <a href={href} target="_blank" rel="noreferrer noopener" className="x-link font-mono text-[12px] text-fg" title={revision}>
      {text}
    </a>
  ) : (
    <span className="font-mono text-[12px] text-fg" title={revision}>
      {text}
    </span>
  );
}

function Count({ value, label, tone }: { value: number; label: string; tone?: 'bad' | 'warn' | 'ok' }) {
  const color = value === 0 || !tone ? 'text-fg-2' : tone === 'bad' ? 'text-bad' : tone === 'warn' ? 'text-warn' : 'text-ok';
  return (
    <span className="inline-flex items-baseline gap-1.5">
      <span className={cn('tabular text-[13px] font-medium', color)}>{value.toLocaleString('en')}</span>
      <span className="text-[12px] text-fg-3">{label}</span>
    </span>
  );
}

/** The facts of a run, in one dense block: verdict, what was compared, how it went. */
export function RunHeader({ run, aside, embedded }: { run: RunMeta; aside?: ReactNode; embedded?: boolean }) {
  const Heading = embedded ? 'h2' : 'h1';
  const pr = pullRequestUrl(run.repository, run.pullRequest);
  const compare = compareUrl(run.repository, run.baseline.revision, run.candidate.revision);
  const s = run.summary;
  return (
    <header className="border-b border-line px-5 py-3">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <StatusDot tone={run.verdict === 'pass' ? 'ok' : s.changed > 0 ? 'bad' : 'warn'} label={run.verdict === 'pass' ? 'Passed' : 'Failed'} />
            <Heading className="truncate text-[14px] font-semibold tracking-[-0.005em] text-fg">{runHeadline(s, run.cancelled)}</Heading>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[12px] text-fg-2">
            {run.pullRequest ? (
              pr ? (
                <a href={pr} target="_blank" rel="noreferrer noopener" className="x-link text-fg">
                  Pull request #{run.pullRequest}
                </a>
              ) : (
                <span className="text-fg">Pull request #{run.pullRequest}</span>
              )
            ) : null}
            {run.ref && !run.ref.startsWith('refs/pull/') ? <span className="font-mono text-[11.5px] text-fg-2">{run.ref.replace(/^refs\/heads\//, '')}</span> : null}
            <span className="inline-flex items-center gap-1.5">
              <Revision repository={run.repository} revision={run.baseline.revision} />
              <span className="text-fg-3">→</span>
              <Revision repository={run.repository} revision={run.candidate.revision} />
            </span>
            {compare ? (
              <a href={compare} target="_blank" rel="noreferrer noopener" className="x-link text-fg-3 hover:text-fg-2">
                compare
              </a>
            ) : null}
            <span className="text-fg-3">·</span>
            <time dateTime={run.startedAt} title={absoluteTime(run.startedAt)} suppressHydrationWarning>
              {relativeTime(run.startedAt)}
            </time>
            <span className="text-fg-3">·</span>
            <span className="tabular">{formatDuration(run.durationMs)}</span>
            {run.workflowRunUrl && /^https:\/\/github\.com\//.test(run.workflowRunUrl) ? (
              <>
                <span className="text-fg-3">·</span>
                <a href={run.workflowRunUrl} target="_blank" rel="noreferrer noopener" className="x-link text-fg-3 hover:text-fg-2">
                  workflow run
                </a>
              </>
            ) : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-x-5 gap-y-1">
          <Count value={s.changed} label="changed" tone="bad" />
          <Count value={s.errors} label={s.errors === 1 ? 'error' : 'errors'} tone="warn" />
          <Count value={s.inconclusive} label="inconclusive" tone="warn" />
          <Count value={s.unchanged} label="unchanged" />
          {s.skipped > 0 ? <Count value={s.skipped} label="skipped" /> : null}
          {aside}
        </div>
      </div>
      {run.violations.length > 0 || run.warnings.length > 0 ? (
        <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-[12px]">
          {run.violations.map((v) => (
            <span key={v} className="text-fg-2">
              <span className="text-bad">Policy</span> · {v}
            </span>
          ))}
          {run.warnings.map((w) => (
            <span key={w} className="text-fg-3">
              Note · {w}
            </span>
          ))}
        </div>
      ) : null}
    </header>
  );
}

function RunFacts({ run }: { run: RunMeta }) {
  const rows: Array<[string, ReactNode]> = [
    ['Baseline', <span key="b" className="break-all font-mono text-[11.5px]">{run.baseline.url}</span>],
    ['Candidate', <span key="c" className="break-all font-mono text-[11.5px]">{run.candidate.url}</span>],
    ['Seed', <span key="s" className="tabular font-mono text-[11.5px]">{run.seed}</span>],
    ['Configuration', <span key="f" className="break-all font-mono text-[11.5px]" title={run.configFingerprint}>{run.configFingerprint.slice(0, 19)}</span>],
    ['Engine', <span key="v" className="font-mono text-[11.5px]">parity {run.toolVersion}</span>],
    ['Run', <span key="r" className="break-all font-mono text-[11.5px]">{run.runId}</span>],
  ];
  return (
    <dl className="grid grid-cols-[110px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-[12.5px]">
      {rows.map(([label, value]) => (
        <div key={label} className="contents">
          <dt className="text-fg-3">{label}</dt>
          <dd className="text-fg-2">{value}</dd>
        </div>
      ))}
    </dl>
  );
}

export interface RunViewProps {
  source: RunSource;
  /** Scenario to open first (from the URL). */
  initialScenarioId?: string;
  onScenarioChange?: (id: string | undefined) => void;
  /** Rendered at the right of the header (e.g. a "demo data" label). */
  headerAside?: ReactNode;
  className?: string;
  /**
   * Embedded in another page (the landing-page demo): headings drop a level so the host page keeps
   * its own h1, and keyboard shortcuts only act while the pointer or focus is inside the viewer.
   */
  embedded?: boolean;
}

/**
 * The behavioural diff viewer: a virtualised list of scenarios on the left,
 * the selected scenario on the right. Everything is reachable from the keyboard.
 */
export function RunView({ source, initialScenarioId, onScenarioChange, headerAside, className, embedded }: RunViewProps) {
  const [engaged, setEngaged] = useState(false);
  const toast = useToast();
  const [rows, setRows] = useState<ScenarioRow[]>(source.scenarios);
  const [filter, setFilter] = useState<ScenarioFilter>(() => ({
    outcome: source.run.summary.changed > 0 ? 'changed' : source.run.summary.errors > 0 ? 'error' : 'all',
    query: '',
    review: 'any',
  }));
  const visible = useMemo(() => filterScenarios(rows, filter), [rows, filter]);
  const [selectedId, setSelectedId] = useState<string | undefined>(() => initialScenarioId ?? undefined);
  const [details, setDetails] = useState<Record<string, ScenarioDetail>>({});
  const [failure, setFailure] = useState<Record<string, string>>({});
  const [activeDifference, setActiveDifference] = useState<string | undefined>();
  const [showFacts, setShowFacts] = useState(false);
  const [mobilePane, setMobilePane] = useState<'list' | 'detail'>(initialScenarioId ? 'detail' : 'list');
  const list = useRef<ScenarioListHandle>(null);
  const detailPane = useRef<HTMLDivElement>(null);

  // A new source for the same run (the full list replacing the first slice of a
  // large run) only brings more rows: what is selected and loaded stays.
  const loadedRun = useRef(source.run.id);
  useEffect(() => {
    setRows(source.scenarios);
    if (loadedRun.current === source.run.id) return;
    loadedRun.current = source.run.id;
    setDetails({});
    setFailure({});
  }, [source]);

  // Select the first visible scenario when nothing (valid) is selected.
  useEffect(() => {
    if (selectedId && rows.some((row) => row.id === selectedId)) return;
    setSelectedId(visible[0]?.id);
  }, [visible, rows, selectedId]);

  const select = useCallback(
    (id: string | undefined, focusDetail = true) => {
      setSelectedId(id);
      setActiveDifference(undefined);
      onScenarioChange?.(id);
      if (focusDetail) setMobilePane('detail');
      detailPane.current?.scrollTo({ top: 0 });
    },
    [onScenarioChange],
  );

  // Load the selected scenario (once), and warm the next one for instant j/k.
  useEffect(() => {
    if (!selectedId) return;
    const index = visible.findIndex((row) => row.id === selectedId);
    const wanted = [selectedId, visible[index + 1]?.id].filter((id): id is string => !!id && !details[id] && !failure[id]);
    let cancelled = false;
    for (const id of wanted) {
      source
        .loadScenario(id)
        .then((detail) => !cancelled && setDetails((current) => (current[id] ? current : { ...current, [id]: detail })))
        .catch((error: unknown) => !cancelled && setFailure((current) => ({ ...current, [id]: error instanceof Error ? error.message : 'Unknown error' })));
    }
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedId, source, visible]);

  const detail = selectedId ? details[selectedId] : undefined;

  const classify = useCallback(
    (differenceIds: string[], classification: Classification) => {
      if (!selectedId || !detail || !source.canReview) return;
      const scenarioId = selectedId;
      const previous = detail.reviews;
      const reviews: Record<string, ReviewEntry> = { ...previous };
      for (const id of differenceIds) {
        if (classification === 'unreviewed') delete reviews[id];
        else reviews[id] = { classification, by: 'you', at: new Date().toISOString() };
      }
      const apply = (next: Record<string, ReviewEntry>) => {
        setDetails((current) => (current[scenarioId] ? { ...current, [scenarioId]: { ...current[scenarioId]!, reviews: next } } : current));
        setRows((current) => current.map((row) => (row.id === scenarioId ? { ...row, review: rollup(allDifferences(detail.scenario), next) } : row)));
      };
      apply(reviews);
      source.classify(scenarioId, differenceIds, classification).then(
        () => toast(differenceIds.length === 1 ? `Marked ${CLASSIFICATION_LABEL[classification].toLowerCase()}` : `Marked ${differenceIds.length} differences ${CLASSIFICATION_LABEL[classification].toLowerCase()}`),
        (error: unknown) => {
          apply(previous);
          toast(error instanceof Error ? error.message : 'The classification could not be saved.', 'bad');
        },
      );
    },
    [detail, selectedId, source, toast],
  );

  const move = (delta: number) => {
    if (visible.length === 0) return;
    const index = visible.findIndex((row) => row.id === selectedId);
    const next = visible[Math.min(visible.length - 1, Math.max(0, (index === -1 ? 0 : index) + delta))];
    if (next) select(next.id, false);
  };
  const moveDifference = (delta: number) => {
    if (!detail) return;
    const all = allDifferences(detail.scenario);
    if (all.length === 0) return;
    const index = all.findIndex((d) => d.id === activeDifference);
    const next = all[index === -1 ? (delta > 0 ? 0 : all.length - 1) : (index + delta + all.length) % all.length];
    setActiveDifference(next?.id);
  };

  useHotkeys([
    { keys: 'j', handler: () => move(1) },
    { keys: 'k', handler: () => move(-1) },
    { keys: 'arrowdown', handler: () => move(1) },
    { keys: 'arrowup', handler: () => move(-1) },
    { keys: '/', handler: () => list.current?.focusSearch() },
    { keys: ']', handler: () => moveDifference(1) },
    { keys: '[', handler: () => moveDifference(-1) },
    { keys: 'u', handler: () => setFilter((f) => ({ ...f, review: f.review === 'unreviewed' ? 'any' : 'unreviewed' })) },
    { keys: 'i', handler: () => setShowFacts((v) => !v) },
    ...CLASSIFICATIONS.map((classification, index) => ({
      keys: String(index + 1),
      handler: () => {
        if (!source.canReview || !detail) return;
        const target = activeDifference ?? allDifferences(detail.scenario)[0]?.id;
        if (target) {
          setActiveDifference(target);
          classify([target], classification);
        }
      },
    })),
  ], !embedded || engaged);

  const reviewTotals = useMemo(() => rows.reduce((acc, row) => ({ total: acc.total + row.review.total, unreviewed: acc.unreviewed + row.review.unreviewed }), { total: 0, unreviewed: 0 }), [rows]);

  return (
    <div
      className={cn('flex h-full min-h-0 flex-col', className)}
      onMouseEnter={embedded ? () => setEngaged(true) : undefined}
      onMouseLeave={embedded ? () => setEngaged(false) : undefined}
      onFocus={embedded ? () => setEngaged(true) : undefined}
      onBlur={embedded ? (event) => !event.currentTarget.contains(event.relatedTarget) && setEngaged(false) : undefined}
    >
      <RunHeader
        run={source.run}
        embedded={embedded}
        aside={
          <span className="flex items-center gap-2">
            {reviewTotals.total > 0 ? (
              <span className="text-[12px] text-fg-3" title="Differences still marked unreviewed in this run">
                <span className={cn('tabular font-medium', reviewTotals.unreviewed > 0 ? 'text-fg' : 'text-ok')}>{reviewTotals.total - reviewTotals.unreviewed}</span>/{reviewTotals.total} reviewed
              </span>
            ) : null}
            <button type="button" onClick={() => setShowFacts((v) => !v)} aria-expanded={showFacts} className="flex h-6 items-center gap-1.5 rounded-[5px] px-1.5 text-[12px] text-fg-2 hover:bg-hover hover:text-fg">
              Details <Kbd>i</Kbd>
            </button>
            {headerAside}
          </span>
        }
      />
      {showFacts ? (
        <div className="border-b border-line bg-surface px-5 py-3">
          <RunFacts run={source.run} />
        </div>
      ) : null}
      <div className="grid min-h-0 flex-1 grid-cols-1 md:grid-cols-[minmax(260px,340px)_minmax(0,1fr)]">
        <aside className={cn('min-h-0 border-line md:border-r', mobilePane === 'detail' ? 'hidden md:block' : 'block')}>
          <ScenarioList ref={list} rows={rows} visible={visible} filter={filter} onFilter={setFilter} selectedId={selectedId} onSelect={(id) => select(id)} />
        </aside>
        <div ref={detailPane} className={cn('min-h-0 overflow-auto', mobilePane === 'list' ? 'hidden md:block' : 'block')}>
          <button type="button" onClick={() => setMobilePane('list')} className="m-3 flex h-7 items-center rounded-[var(--x-radius)] border border-line px-2.5 text-[12.5px] text-fg-2 md:hidden">
            ← Scenarios
          </button>
          {selectedId ? (
            <ScenarioDetailView
              run={source.run}
              detail={detail}
              loading={!detail && !failure[selectedId]}
              error={failure[selectedId]}
              canReview={source.canReview}
              reviewNote={source.reviewNote}
              onClassify={classify}
              activeDifferenceId={activeDifference}
              onActiveDifference={setActiveDifference}
              embedded={embedded}
            />
          ) : (
            <div className="px-6 py-16 text-[13px] leading-relaxed text-fg-3">
              {rows.length === 0 ? (
                'This run contains no scenarios.'
              ) : (
                <>
                  No scenario matches the current filter.
                  {source.run.summary.changed === 0 && filter.outcome === 'changed' ? <Badge className="ml-2" tone="ok">nothing changed</Badge> : null}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
