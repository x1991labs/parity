'use client';

import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useMemo, useState } from 'react';
import { Button, buttonClass, Dialog, EmptyState, Skeleton, useToast } from '@x1991/ui';
import { useCommands, useCrumbs } from '@/components/shell/app-shell';
import { RunView } from '@/components/workspace/run-view';
import { runTitle } from '@/components/workspace/model';
import { api, paths } from '@/lib/api-client';
import type { RunDetailResponse } from '@/lib/api-types';
import { createApiSource } from '@/lib/workspace/api-source';
import { describeError, PLAN_NAME, useApi, useWorkspace } from '@/lib/workspace/context';

function Run() {
  const { project: slug, run: runId } = useParams<{ project: string; run: string }>();
  const search = useSearchParams();
  const router = useRouter();
  const toast = useToast();
  const { org } = useWorkspace();
  // Two requests in parallel: the first slice (a few dozen kilobytes) makes the
  // page usable at once; the full list of a large run (megabytes for 10,000
  // scenarios) replaces it when it arrives. Selection and loaded details carry over.
  const { data: first } = useApi<RunDetailResponse>(paths.runFirst(org.id, runId));
  const { data: full, error } = useApi<RunDetailResponse>(paths.run(org.id, runId));
  const data = full ?? first;
  const [confirmDelete, setConfirmDelete] = useState(false);

  const reviewNote = useMemo(() => {
    if (!data || data.can_review) return undefined;
    if (!org.entitlements.capabilities.review) return `Classifying differences is available on the Pro and Team plans (this workspace is on ${PLAN_NAME[org.plan]}).`;
    if (org.role === 'viewer') return 'Viewers can read runs but not classify differences.';
    return 'On the Pro plan only admins classify differences. The Team plan lets every member review.';
  }, [data, org]);
  const source = useMemo(() => (data ? createApiSource(org.id, data, reviewNote) : null), [data, org.id, reviewNote]);

  useCrumbs([{ label: 'Projects', href: '/app' }, { label: data?.project.name ?? slug, href: `/app/projects/${slug}` }, { label: source ? runTitle(source.run) : 'Run' }]);
  useCommands('run', org.role === 'admin' && data ? [{ id: 'delete-run', title: 'Delete this run…', group: 'Run', run: () => setConfirmDelete(true) }] : []);

  if (error) {
    return (
      <div className="px-6">
        <EmptyState title={error.status === 404 ? 'Run not found' : 'This run could not be loaded'} action={<Link href={`/app/projects/${slug}`} className={buttonClass('secondary')}>Back to runs</Link>}>
          {error.status === 404 ? 'It may have passed its retention period, been deleted, or belong to another workspace.' : describeError(error)}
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
    <>
      <RunView
        source={source}
        initialScenarioId={search.get('s') ?? undefined}
        onScenarioChange={(id) => {
          const params = new URLSearchParams(search.toString());
          if (id) params.set('s', id);
          else params.delete('s');
          router.replace(`/app/projects/${slug}/runs/${runId}?${params.toString()}`, { scroll: false });
        }}
      />
      <Dialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        title="Delete this run?"
        description="The run, its stored responses and its place in the history are removed. Classifications made for these revisions are kept in the audit log. This cannot be undone."
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirmDelete(false)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={async () => {
                try {
                  await api.deleteRun(org.id, runId);
                  toast('Run deleted');
                  router.push(`/app/projects/${slug}`);
                } catch (e) {
                  toast(describeError(e), 'bad');
                  setConfirmDelete(false);
                }
              }}
            >
              Delete run
            </Button>
          </>
        }
      />
    </>
  );
}

export default function RunPage() {
  return (
    <Suspense>
      <Run />
    </Suspense>
  );
}
