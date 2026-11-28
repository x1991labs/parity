'use client';

import { useEffect, useState } from 'react';
import { EmptyState, Skeleton } from '@x1991/ui';
import { useCrumbs } from '@/components/shell/app-shell';
import { RunsTable } from '@/components/workspace/runs-table';
import type { RunMeta } from '@/components/workspace/model';
import { DEMO_PROJECT, loadDemoRuns } from '@/lib/demo/data';

export default function DemoProjectPage() {
  const [runs, setRuns] = useState<RunMeta[] | null>(null);
  const [error, setError] = useState<string>();
  useCrumbs([{ label: 'Projects' }, { label: DEMO_PROJECT.name }]);
  useEffect(() => {
    loadDemoRuns().then(setRuns, (e: Error) => setError(e.message));
  }, []);
  return (
    <div className="mx-auto max-w-[1100px] px-5 py-6">
      <header className="mb-5">
        <h1 className="text-[18px] font-semibold tracking-[-0.015em] text-fg">{DEMO_PROJECT.name}</h1>
        <p className="mt-1 font-mono text-[12px] text-fg-3">github.com/{DEMO_PROJECT.repository}</p>
      </header>
      <h2 className="mb-2 text-[12px] font-medium text-fg-2">Runs</h2>
      {error ? (
        <EmptyState title="The demo data could not be loaded">{error}</EmptyState>
      ) : runs === null ? (
        <div className="space-y-2">
          {Array.from({ length: 6 }, (_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : (
        <RunsTable runs={runs} hrefFor={(run) => `/demo/runs/${run.id}`} />
      )}
      <p className="mt-4 max-w-2xl text-[12.5px] leading-relaxed text-fg-3">
        Start with the most recent run: a release candidate with seven seeded regressions and one intentional change. Then look at the run where the candidate was unreachable — an environment error, not a behavioural result.
      </p>
    </div>
  );
}
