'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { Button, Dialog, EmptyState, Field, Input, Skeleton, StatusDot, Textarea, useToast } from '@x1991/ui';
import { useCommands, useCrumbs } from '@/components/shell/app-shell';
import { relativeTime, runHeadline, shortRevision } from '@/components/workspace/model';
import { api, paths } from '@/lib/api-client';
import type { ProjectListItem, ProjectsResponse } from '@/lib/api-types';
import { describeError, useApi, useWorkspace } from '@/lib/workspace/context';

function NewProjectDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const { org } = useWorkspace();
  const router = useRouter();
  const toast = useToast();
  const [name, setName] = useState('');
  const [repository, setRepository] = useState('');
  const [description, setDescription] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async () => {
    setBusy(true);
    setError(undefined);
    try {
      const { project } = await api.createProject(org.id, { name: name.trim(), repository_url: repository.trim() || null, description: description.trim() });
      toast('Project created');
      onClose();
      router.push(`/app/projects/${project.slug}`);
    } catch (e) {
      setError(describeError(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog
      open={open}
      onClose={onClose}
      title="New project"
      description="A project is one API. Its runs come from the CLI or from CI."
      footer={
        <>
          <Button variant="ghost" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || name.trim().length === 0} onClick={submit}>
            Create project
          </Button>
        </>
      }
    >
      <form
        className="space-y-3.5"
        onSubmit={(event) => {
          event.preventDefault();
          if (name.trim()) void submit();
        }}
      >
        <Field label="Name" htmlFor="np-name">
          <Input id="np-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="shop-api" autoFocus maxLength={80} />
        </Field>
        <Field label="Repository" htmlFor="np-repo" hint="Optional. Used to link revisions and pull requests.">
          <Input id="np-repo" value={repository} onChange={(e) => setRepository(e.target.value)} placeholder="https://github.com/acme/shop-api" inputMode="url" />
        </Field>
        <Field label="Description" htmlFor="np-desc">
          <Textarea id="np-desc" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={500} />
        </Field>
        {error ? <p className="text-[12.5px] text-bad">{error}</p> : null}
      </form>
    </Dialog>
  );
}

function ProjectRow({ project }: { project: ProjectListItem }) {
  const run = project.latest_run;
  const tone = !run ? 'neutral' : run.verdict === 'pass' ? 'ok' : run.summary.changed > 0 ? 'bad' : 'warn';
  return (
    <Link href={`/app/projects/${project.slug}`} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-6 gap-y-1 border-b border-line px-3.5 py-3 last:border-b-0 hover:bg-hover md:grid-cols-[minmax(0,1.1fr)_minmax(0,1.6fr)_110px]">
      <span className="min-w-0">
        <span className="block truncate text-[13.5px] font-medium text-fg">{project.name}</span>
        <span className="block truncate font-mono text-[11.5px] text-fg-3">{project.repository_url?.replace(/^https?:\/\//, '') ?? 'no repository linked'}</span>
      </span>
      <span className="hidden min-w-0 items-center gap-2 md:flex">
        <StatusDot tone={tone} shape={run ? 'filled' : 'dash'} />
        {run ? (
          <span className="min-w-0">
            <span className="block truncate text-[12.5px] text-fg">{runHeadline(run.summary, run.cancelled)}</span>
            <span className="block truncate text-[11.5px] text-fg-3">
              {run.pull_request ? `PR #${run.pull_request} · ` : ''}
              <span className="font-mono">
                {shortRevision(run.baseline.revision ?? undefined)} → {shortRevision(run.candidate.revision ?? undefined)}
              </span>
              {project.unreviewed_changes > 0 ? <span className="text-fg-2"> · {project.unreviewed_changes} to review</span> : null}
            </span>
          </span>
        ) : (
          <span className="text-[12.5px] text-fg-3">No runs yet</span>
        )}
      </span>
      <span className="tabular text-right text-[12px] text-fg-3" suppressHydrationWarning>
        {run ? relativeTime(run.started_at) : `${project.run_count} runs`}
      </span>
    </Link>
  );
}

export default function ProjectsPage() {
  const { org } = useWorkspace();
  const { data, error, mutate } = useApi<ProjectsResponse>(paths.projects(org.id));
  const [creating, setCreating] = useState(false);
  const canCreate = org.role === 'admin';
  const limit = org.entitlements.limits.max_projects;
  const atLimit = limit !== null && (data?.projects.length ?? 0) >= limit;
  useCrumbs([{ label: org.name }, { label: 'Projects' }]);
  useCommands('projects', canCreate ? [{ id: 'new-project', title: 'New project', group: 'Projects', run: () => setCreating(true) }] : []);

  return (
    <div className="mx-auto max-w-[1100px] px-5 py-6">
      <header className="mb-4 flex items-center justify-between gap-4">
        <h1 className="text-[18px] font-semibold tracking-[-0.015em] text-fg">Projects</h1>
        {canCreate ? (
          <Button variant="primary" disabled={atLimit} title={atLimit ? `The ${org.plan} plan allows ${limit} project${limit === 1 ? '' : 's'}.` : undefined} onClick={() => setCreating(true)}>
            New project
          </Button>
        ) : null}
      </header>
      {error ? (
        <EmptyState title="Projects could not be loaded" action={<Button onClick={() => mutate()}>Try again</Button>}>
          {describeError(error)}
        </EmptyState>
      ) : !data ? (
        <div className="space-y-2">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : data.projects.length === 0 ? (
        <EmptyState
          title="No projects yet"
          action={
            canCreate ? (
              <Button variant="primary" onClick={() => setCreating(true)}>
                New project
              </Button>
            ) : undefined
          }
        >
          <p>A project collects the comparison runs of one API. Create one, add a project token to your CI, and each pull request&rsquo;s behavioural diff will appear here.</p>
          <p className="mt-2">
            Parity itself runs on your machine or CI runner; this workspace only receives the redacted result.{' '}
            <Link href="/docs/hosted-workspace" className="x-link text-fg">
              How uploads work
            </Link>
          </p>
        </EmptyState>
      ) : (
        <div className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
          {data.projects.map((project) => (
            <ProjectRow key={project.id} project={project} />
          ))}
        </div>
      )}
      <NewProjectDialog open={creating} onClose={() => setCreating(false)} />
    </div>
  );
}
