'use client';

import Link from 'next/link';
import { useParams } from 'next/navigation';
import { useState } from 'react';
import useSWRInfinite from 'swr/infinite';
import { Button, buttonClass, EmptyState, Segmented, Skeleton } from '@x1991/ui';
import { useCrumbs } from '@/components/shell/app-shell';
import { RunsTable } from '@/components/workspace/runs-table';
import { fetcher, paths } from '@/lib/api-client';
import type { ProjectListItem, RunsResponse } from '@/lib/api-types';
import { runMetaFromDto } from '@/lib/workspace/api-source';
import { describeError, useApi, useWorkspace } from '@/lib/workspace/context';

type VerdictFilter = 'all' | 'fail' | 'pass';

function GettingStarted({ project }: { project: ProjectListItem }) {
  return (
    <EmptyState
      title="No runs yet"
      className="max-w-xl"
      action={
        <>
          <Link href={`/app/projects/${project.slug}/settings?tab=tokens`} className={buttonClass('primary')}>
            Create a project token
          </Link>
          <Link href="/docs/hosted-workspace" className={buttonClass('ghost')}>
            Read the guide
          </Link>
        </>
      }
    >
      <p>Runs are produced by the CLI on your machine or in CI, then uploaded here already redacted.</p>
      <pre className="mt-3 overflow-x-auto rounded-[var(--x-radius)] border border-line bg-surface p-3 font-mono text-[12px] leading-relaxed text-fg">
        {`export PARITY_TOKEN=pty_…        # from Settings → Tokens\nparity compare --upload`}
      </pre>
      <p className="mt-3">In GitHub Actions, pass the token as the action&rsquo;s <code className="font-mono text-[12px]">token</code> input.</p>
    </EmptyState>
  );
}

export default function ProjectPage() {
  const { project: slug } = useParams<{ project: string }>();
  const { org } = useWorkspace();
  const [verdict, setVerdict] = useState<VerdictFilter>('all');
  const { data: projectData, error: projectError } = useApi<{ project: ProjectListItem }>(paths.project(org.id, slug));
  const project = projectData?.project;
  const { data, error, size, setSize, isValidating } = useSWRInfinite<RunsResponse>(
    (index, previous) => {
      if (previous && !previous.next_cursor) return null;
      return paths.runs(org.id, slug, { limit: 50, verdict: verdict === 'all' ? undefined : verdict, cursor: previous?.next_cursor ?? undefined });
    },
    fetcher,
    { revalidateOnFocus: false, revalidateFirstPage: false },
  );
  useCrumbs([{ label: 'Projects', href: '/app' }, { label: project?.name ?? slug }]);

  const runs = (data ?? []).flatMap((page) => page.runs).map((run) => runMetaFromDto(run));
  const hasMore = !!data?.[data.length - 1]?.next_cursor;
  const env = project?.environments;

  if (projectError) {
    return (
      <div className="px-6">
        <EmptyState title={projectError.status === 404 ? 'Project not found' : 'This project could not be loaded'} action={<Link href="/app" className={buttonClass('secondary')}>All projects</Link>}>
          {projectError.status === 404 ? 'It may have been deleted, or it belongs to another workspace.' : describeError(projectError)}
        </EmptyState>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-[1100px] px-5 py-6">
      <header className="mb-5 flex flex-wrap items-start justify-between gap-4">
        <div className="min-w-0">
          {project ? <h1 className="truncate text-[18px] font-semibold tracking-[-0.015em] text-fg">{project.name}</h1> : <Skeleton className="h-6 w-40" />}
          {project?.repository_url ? (
            <a href={/^https:\/\//.test(project.repository_url) ? project.repository_url : undefined} target="_blank" rel="noreferrer noopener" className="x-link mt-1 inline-block font-mono text-[12px] text-fg-3">
              {project.repository_url.replace(/^https?:\/\//, '')}
            </a>
          ) : null}
          {project?.description ? <p className="mt-1.5 max-w-2xl text-[13px] leading-relaxed text-fg-2">{project.description}</p> : null}
        </div>
        <Link href={`/app/projects/${slug}/settings`} className={buttonClass('secondary')}>
          Settings
        </Link>
      </header>

      {project && (env?.baseline.url || env?.candidate.url || env?.baseline.label || env?.candidate.label) ? (
        <dl className="mb-6 grid gap-x-8 gap-y-1 rounded-[var(--x-radius-lg)] border border-line px-3.5 py-2.5 text-[12.5px] sm:grid-cols-2">
          {(['baseline', 'candidate'] as const).map((side) => (
            <div key={side} className="flex min-w-0 items-baseline gap-3">
              <dt className="w-[72px] shrink-0 capitalize text-fg-3">{side}</dt>
              <dd className="min-w-0 truncate text-fg-2">
                {env?.[side].label ? <span className="text-fg">{env[side].label} </span> : null}
                <span className="font-mono text-[11.5px]">{env?.[side].url}</span>
              </dd>
            </div>
          ))}
        </dl>
      ) : null}

      <div className="mb-2 flex items-center justify-between">
        <h2 className="text-[12px] font-medium text-fg-2">
          Runs {project ? <span className="tabular ml-1 text-fg-3">{project.run_count}</span> : null}
        </h2>
        <Segmented
          label="Verdict"
          size="sm"
          value={verdict}
          onChange={setVerdict}
          options={[
            { value: 'all', label: 'All' },
            { value: 'fail', label: 'Failed' },
            { value: 'pass', label: 'Passed' },
          ]}
        />
      </div>

      {error ? (
        <EmptyState title="Runs could not be loaded">{describeError(error)}</EmptyState>
      ) : !data ? (
        <div className="space-y-2">
          {Array.from({ length: 5 }, (_, i) => (
            <Skeleton key={i} className="h-10 w-full" />
          ))}
        </div>
      ) : runs.length === 0 ? (
        project && project.run_count === 0 ? (
          <GettingStarted project={project} />
        ) : (
          <EmptyState title={`No ${verdict === 'fail' ? 'failed' : 'passed'} runs`}>
            <button type="button" className="x-link text-fg" onClick={() => setVerdict('all')}>
              Show all runs
            </button>
          </EmptyState>
        )
      ) : (
        <>
          <RunsTable runs={runs} hrefFor={(run) => `/app/projects/${slug}/runs/${run.id}`} maxHeight={640} />
          {hasMore ? (
            <div className="mt-3">
              <Button onClick={() => setSize(size + 1)} disabled={isValidating}>
                Load older runs
              </Button>
            </div>
          ) : null}
          {project ? <p className="mt-3 text-[12px] text-fg-3">History is kept for {project.effective_retention_days} days on this plan.</p> : null}
        </>
      )}
    </div>
  );
}
