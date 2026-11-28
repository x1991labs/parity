'use client';

import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { EmptyState, Skeleton, buttonClass } from '@x1991/ui';
import Link from 'next/link';
import { useCrumbs } from '@/components/shell/app-shell';
import { RunView } from '@/components/workspace/run-view';
import { runTitle, type RunSource } from '@/components/workspace/model';
import { createDemoSource, DEMO_PROJECT } from '@/lib/demo/data';

function DemoRun() {
  const { run } = useParams<{ run: string }>();
  const search = useSearchParams();
  const router = useRouter();
  const [source, setSource] = useState<RunSource | null>(null);
  const [error, setError] = useState<string>();
  const stress = Number(search.get('stress')) || undefined;

  useEffect(() => {
    setSource(null);
    setError(undefined);
    createDemoSource(run, { stress }).then(setSource, (e: Error) => setError(e.message));
  }, [run, stress]);

  useCrumbs([{ label: 'Projects' }, { label: DEMO_PROJECT.name, href: '/demo' }, { label: source ? runTitle(source.run) : 'Run' }]);

  if (error) {
    return (
      <div className="px-6">
        <EmptyState title="This demo run does not exist" action={<Link href="/demo" className={buttonClass('secondary')}>Back to runs</Link>}>
          {error}
        </EmptyState>
      </div>
    );
  }
  if (!source) {
    return (
      <div className="space-y-3 p-5" aria-busy="true">
        <Skeleton className="h-6 w-1/3" />
        <Skeleton className="h-4 w-1/2" />
        <Skeleton className="mt-6 h-[60vh] w-full" />
      </div>
    );
  }
  return (
    <RunView
      source={source}
      initialScenarioId={search.get('s') ?? undefined}
      onScenarioChange={(id) => {
        const params = new URLSearchParams(search.toString());
        if (id) params.set('s', id);
        else params.delete('s');
        router.replace(`/demo/runs/${run}?${params.toString()}`, { scroll: false });
      }}
    />
  );
}

export default function DemoRunPage() {
  return (
    <Suspense>
      <DemoRun />
    </Suspense>
  );
}
