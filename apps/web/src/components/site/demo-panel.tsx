'use client';

import dynamic from 'next/dynamic';
import Link from 'next/link';
import { startTransition, useEffect, useRef, useState } from 'react';
import { Skeleton, ToastProvider } from '@x1991/ui';
import type { RunSource } from '@/components/workspace/model';

const RUN = '07-pr-128-release';
const SCENARIO = 'workflow:order-lifecycle';

function PanelSkeleton() {
  return (
    <div className="flex h-full flex-col" aria-busy="true" aria-label="Loading the demonstration run">
      <div className="space-y-2 border-b border-line px-5 py-4">
        <Skeleton className="h-4 w-64 max-w-full" />
        <Skeleton className="h-3 w-96 max-w-full" />
      </div>
      <div className="grid min-h-0 flex-1 md:grid-cols-[340px_minmax(0,1fr)]">
        <div className="hidden space-y-2 border-r border-line p-3 md:block">
          {Array.from({ length: 9 }, (_, i) => (
            <Skeleton key={i} className="h-7 w-full" />
          ))}
        </div>
        <div className="space-y-3 p-5">
          <Skeleton className="h-5 w-1/2" />
          <Skeleton className="h-3 w-2/3" />
          <Skeleton className="h-40 w-full" />
          <Skeleton className="h-48 w-full" />
        </div>
      </div>
    </div>
  );
}

const RunView = dynamic(() => import('@/components/workspace/run-view').then((m) => m.RunView), { ssr: false, loading: () => <PanelSkeleton /> });

/**
 * The real diff viewer on a real engine report, embedded in the landing page.
 * The data is the Shop API example from this repository; nothing is fetched
 * from, or sent to, the hosted service.
 */
export function DemoPanel() {
  const frame = useRef<HTMLDivElement>(null);
  const [source, setSource] = useState<RunSource | null>(null);
  const [error, setError] = useState<string>();

  // The viewer and its data are heavy and sit below the fold on most screens.
  // Nothing is downloaded or executed until the panel is about to scroll into
  // view (or receives focus), so the rest of the page stays static and idle.
  const [wanted, setWanted] = useState(false);
  useEffect(() => {
    const node = frame.current;
    if (!node || wanted) return;
    if (typeof IntersectionObserver === 'undefined') {
      setWanted(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setWanted(true);
      },
      { rootMargin: '200px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [wanted]);

  useEffect(() => {
    if (!wanted) return;
    let cancelled = false;
    import('@/lib/demo/data')
      .then((m) => m.createDemoSource(RUN))
      .then(
        (loaded) => {
          // A transition lets React render the viewer in small slices instead of
          // one long task, so the page stays responsive while it appears.
          if (!cancelled) startTransition(() => setSource(loaded));
        },
        (e: Error) => {
          if (!cancelled) setError(e.message);
        },
      );
    return () => {
      cancelled = true;
    };
  }, [wanted]);

  // The viewer registers page-wide shortcuts (j/k, arrows, /). On this page they
  // must only apply while focus is inside the viewer, so the arrow keys keep
  // scrolling the page everywhere else.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target;
      if (frame.current && target instanceof Node && frame.current.contains(target)) return;
      event.stopPropagation();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);

  return (
    <section aria-labelledby="demo-title" className="overflow-hidden rounded-[10px] border border-line-strong bg-bg">
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 border-b border-line bg-surface px-4 py-2.5">
        <p id="demo-title" className="min-w-0 text-[12.5px] leading-relaxed text-fg-2">
          <span className="font-medium text-fg">Demo data</span> — the Shop API example from this repository, with deliberately seeded regressions.
        </p>
        <Link href={`/demo/runs/${RUN}?s=${encodeURIComponent(SCENARIO)}`} prefetch={false} className="x-link shrink-0 text-[12.5px] text-fg">
          Open the full demo
        </Link>
      </div>
      <div ref={frame} tabIndex={-1} onFocus={() => setWanted(true)} className="h-[640px] max-h-[82dvh] min-h-[460px] outline-none">
        {error ? (
          <div className="flex h-full flex-col items-center justify-center gap-2 px-6 text-center">
            <p className="text-[13px] font-medium text-fg">The demonstration run could not be loaded</p>
            <p className="max-w-sm text-[12.5px] text-fg-3">{error}</p>
            <Link href="/demo" className="x-link text-[12.5px] text-fg">
              Open the demo instead
            </Link>
          </div>
        ) : source ? (
          <ToastProvider>
            <RunView source={source} initialScenarioId={SCENARIO} embedded />
          </ToastProvider>
        ) : (
          <PanelSkeleton />
        )}
      </div>
    </section>
  );
}
