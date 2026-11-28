'use client';

import Link from 'next/link';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { mutate as globalMutate } from 'swr';
import { Badge, Button, buttonClass, Dialog, EmptyState, Field, Input, SectionTitle, Select, Skeleton, Textarea, useToast } from '@x1991/ui';
import { useCrumbs } from '@/components/shell/app-shell';
import { absoluteTime, relativeTime } from '@/components/workspace/model';
import { api, paths } from '@/lib/api-client';
import type { AuditResponse, NotificationSubscriptionResponse, PolicySettings, ProjectListItem, TokensResponse, UpdateProjectRequest } from '@/lib/api-types';
import type { PolicyAction } from '@x1991/parity-report';
import { AuditTable } from '@/components/workspace/audit-table';
import { describeError, useApi, useWorkspace } from '@/lib/workspace/context';

const TABS = ['general', 'environments', 'policies', 'tokens', 'notifications', 'audit'] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = { general: 'General', environments: 'Environments', policies: 'Policies', tokens: 'Tokens', notifications: 'Notifications', audit: 'Audit log' };

const POLICY_COPY: Record<keyof PolicySettings, { label: string; hint: string }> = {
  unexpected_changes: { label: 'Behavioural changes', hint: 'A scenario behaved differently in the candidate.' },
  environment_errors: { label: 'Environment errors', hint: 'A request could not be completed. Says nothing about behaviour.' },
  inconclusive: { label: 'Inconclusive results', hint: 'The comparison ran but cannot support a verdict.' },
};

function useSave(slug: string) {
  const { org } = useWorkspace();
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const save = async (body: UpdateProjectRequest, message = 'Saved') => {
    setBusy(true);
    try {
      const result = await api.updateProject(org.id, slug, body);
      await globalMutate(paths.project(org.id, slug));
      await globalMutate(paths.projects(org.id));
      toast(message);
      return result.project;
    } catch (e) {
      toast(describeError(e), 'bad');
      return null;
    } finally {
      setBusy(false);
    }
  };
  return { save, busy };
}

function General({ project, admin }: { project: ProjectListItem; admin: boolean }) {
  const { org } = useWorkspace();
  const router = useRouter();
  const toast = useToast();
  const { save, busy } = useSave(project.slug);
  const [name, setName] = useState(project.name);
  const [repository, setRepository] = useState(project.repository_url ?? '');
  const [description, setDescription] = useState(project.description);
  const [retention, setRetention] = useState(project.retention_days === null ? '' : String(project.retention_days));
  const [confirm, setConfirm] = useState('');
  const [deleting, setDeleting] = useState(false);
  const limits = org.entitlements.limits;
  const configurable = org.entitlements.capabilities.configurable_retention;
  return (
    <div className="space-y-8">
      <section className="space-y-4">
        <SectionTitle>Project</SectionTitle>
        <Field label="Name" htmlFor="ps-name">
          <Input id="ps-name" value={name} onChange={(e) => setName(e.target.value)} disabled={!admin} maxLength={80} />
        </Field>
        <Field label="Repository" htmlFor="ps-repo" hint="Used to link revisions and pull requests to GitHub.">
          <Input id="ps-repo" value={repository} onChange={(e) => setRepository(e.target.value)} disabled={!admin} placeholder="https://github.com/acme/shop-api" />
        </Field>
        <Field label="Description" htmlFor="ps-desc">
          <Textarea id="ps-desc" value={description} onChange={(e) => setDescription(e.target.value)} disabled={!admin} maxLength={500} />
        </Field>
        <Field
          label="History retention (days)"
          htmlFor="ps-ret"
          hint={configurable ? `Leave empty for the plan default (${limits.default_retention_days} days). Maximum ${limits.max_retention_days}. Currently enforced: ${project.effective_retention_days} days.` : `Fixed at ${project.effective_retention_days} days on this plan. Runs older than that, and their stored responses, are deleted.`}
        >
          <Input id="ps-ret" value={retention} onChange={(e) => setRetention(e.target.value.replace(/[^0-9]/g, ''))} disabled={!admin || !configurable} inputMode="numeric" className="max-w-[140px]" placeholder={String(limits.default_retention_days)} />
        </Field>
        {admin ? (
          <Button variant="primary" disabled={busy || !name.trim()} onClick={() => save({ name: name.trim(), repository_url: repository.trim() || null, description, ...(configurable ? { retention_days: retention ? Number(retention) : null } : {}) })}>
            Save changes
          </Button>
        ) : (
          <p className="text-[12.5px] text-fg-3">Only workspace admins can change project settings.</p>
        )}
      </section>
      {admin ? (
        <section className="space-y-3">
          <SectionTitle>Delete project</SectionTitle>
          <p className="max-w-xl text-[13px] leading-relaxed text-fg-2">Deletes the project, every run, the stored responses and its tokens. CI jobs using those tokens will fail to upload. This cannot be undone.</p>
          <Button variant="danger" onClick={() => setDeleting(true)}>
            Delete project…
          </Button>
          <Dialog
            open={deleting}
            onClose={() => setDeleting(false)}
            title={`Delete ${project.name}?`}
            description={`Type the project name to confirm.`}
            footer={
              <>
                <Button variant="ghost" onClick={() => setDeleting(false)}>
                  Cancel
                </Button>
                <Button
                  variant="danger"
                  disabled={confirm !== project.name}
                  onClick={async () => {
                    try {
                      await api.deleteProject(org.id, project.slug);
                      await globalMutate(paths.projects(org.id));
                      toast('Project deleted');
                      router.push('/app');
                    } catch (e) {
                      toast(describeError(e), 'bad');
                    }
                  }}
                >
                  Delete project
                </Button>
              </>
            }
          >
            <Input value={confirm} onChange={(e) => setConfirm(e.target.value)} placeholder={project.name} aria-label="Project name" />
          </Dialog>
        </section>
      ) : null}
    </div>
  );
}

function Environments({ project, admin }: { project: ProjectListItem; admin: boolean }) {
  const { save, busy } = useSave(project.slug);
  const [env, setEnv] = useState(project.environments);
  const set = (side: 'baseline' | 'candidate', key: 'label' | 'url' | 'notes', value: string) => setEnv((current) => ({ ...current, [side]: { ...current[side], [key]: value } }));
  return (
    <section className="space-y-5">
      <SectionTitle>Environments</SectionTitle>
      <p className="max-w-xl text-[13px] leading-relaxed text-fg-2">Notes for people reading runs. This is metadata only: the workspace never connects to these addresses. Requests are sent by the CLI on your machine or CI runner, using the URLs in <code className="font-mono text-[12px]">parity.yaml</code>.</p>
      <div className="grid gap-6 md:grid-cols-2">
        {(['baseline', 'candidate'] as const).map((side) => (
          <fieldset key={side} className="space-y-3" disabled={!admin}>
            <legend className="mb-1 text-[12px] font-medium capitalize text-fg">{side}</legend>
            <Field label="Label" htmlFor={`env-${side}-label`}>
              <Input id={`env-${side}-label`} value={env[side].label ?? ''} onChange={(e) => set(side, 'label', e.target.value)} placeholder={side === 'baseline' ? 'main' : 'pull request'} maxLength={80} />
            </Field>
            <Field label="URL" htmlFor={`env-${side}-url`}>
              <Input id={`env-${side}-url`} value={env[side].url ?? ''} onChange={(e) => set(side, 'url', e.target.value)} placeholder={side === 'baseline' ? 'http://localhost:8080' : 'http://localhost:8081'} className="font-mono text-[12px]" />
            </Field>
            <Field label="Notes" htmlFor={`env-${side}-notes`}>
              <Textarea id={`env-${side}-notes`} value={env[side].notes ?? ''} onChange={(e) => set(side, 'notes', e.target.value)} placeholder="How this environment is started and seeded." maxLength={1000} />
            </Field>
          </fieldset>
        ))}
      </div>
      {admin ? (
        <Button variant="primary" disabled={busy} onClick={() => save({ environments: env })}>
          Save environments
        </Button>
      ) : null}
    </section>
  );
}

function Policies({ project, admin }: { project: ProjectListItem; admin: boolean }) {
  const { save, busy } = useSave(project.slug);
  const [policy, setPolicy] = useState<PolicySettings>(project.policy);
  return (
    <section className="space-y-4">
      <SectionTitle>Comparison policies</SectionTitle>
      <p className="max-w-xl text-[13px] leading-relaxed text-fg-2">
        What the team has agreed should fail a check. The policy that actually decides a CI result is the one in <code className="font-mono text-[12px]">parity.yaml</code>, evaluated by the CLI where it runs; each run records the policy it used. Keep the two in step.
      </p>
      <div className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
        {(Object.keys(POLICY_COPY) as Array<keyof PolicySettings>).map((key) => (
          <div key={key} className="flex items-center justify-between gap-4 border-b border-line px-3.5 py-2.5 last:border-b-0">
            <div className="min-w-0">
              <label htmlFor={`pol-${key}`} className="block text-[13px] text-fg">
                {POLICY_COPY[key].label}
              </label>
              <p className="text-[12px] text-fg-3">{POLICY_COPY[key].hint}</p>
            </div>
            <Select id={`pol-${key}`} value={policy[key]} disabled={!admin} onChange={(e) => setPolicy({ ...policy, [key]: e.target.value as PolicyAction })} className="w-[110px] shrink-0">
              <option value="fail">Fail</option>
              <option value="warn">Warn</option>
              <option value="ignore">Ignore</option>
            </Select>
          </div>
        ))}
      </div>
      {admin ? (
        <Button variant="primary" disabled={busy} onClick={() => save({ policy })}>
          Save policies
        </Button>
      ) : null}
    </section>
  );
}

function Tokens({ project, admin }: { project: ProjectListItem; admin: boolean }) {
  const { org } = useWorkspace();
  const toast = useToast();
  const { data, error, mutate } = useApi<TokensResponse>(admin ? paths.tokens(org.id, project.slug) : null);
  const [name, setName] = useState('');
  const [secret, setSecret] = useState<string>();
  const [busy, setBusy] = useState(false);
  if (!admin) return <EmptyState title="Tokens are managed by admins">Project tokens let CI upload reports to this project. Ask a workspace admin to create one.</EmptyState>;
  const active = data?.tokens.filter((t) => !t.revoked_at) ?? [];
  const revoked = data?.tokens.filter((t) => t.revoked_at) ?? [];
  return (
    <section className="space-y-4">
      <SectionTitle>Project tokens</SectionTitle>
      <p className="max-w-xl text-[13px] leading-relaxed text-fg-2">
        A token can do one thing: upload reports to this project. It cannot read runs, and it is not valid for any other project. Store it as a CI secret named <code className="font-mono text-[12px]">PARITY_TOKEN</code>.
      </p>
      <form
        className="flex max-w-md items-end gap-2"
        onSubmit={async (event) => {
          event.preventDefault();
          setBusy(true);
          try {
            const created = await api.createToken(org.id, project.slug, { name: name.trim() });
            setSecret(created.secret);
            setName('');
            await mutate();
          } catch (e) {
            toast(describeError(e), 'bad');
          } finally {
            setBusy(false);
          }
        }}
      >
        <Field label="New token" htmlFor="tok-name" className="flex-1">
          <Input id="tok-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="GitHub Actions" maxLength={80} />
        </Field>
        <Button type="submit" variant="primary" disabled={busy || !name.trim()}>
          Create
        </Button>
      </form>
      {error ? <p className="text-[12.5px] text-bad">{describeError(error)}</p> : null}
      {!data && !error ? <Skeleton className="h-16 w-full" /> : null}
      {data && data.tokens.length === 0 ? <p className="text-[12.5px] text-fg-3">No tokens yet.</p> : null}
      {active.length + revoked.length > 0 ? (
        <div className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
          {[...active, ...revoked].map((token) => (
            <div key={token.id} className="flex items-center justify-between gap-4 border-b border-line px-3.5 py-2.5 last:border-b-0">
              <div className="min-w-0">
                <div className="flex items-center gap-2 text-[13px] text-fg">
                  <span className="truncate">{token.name}</span>
                  {token.revoked_at ? <Badge outline>revoked</Badge> : null}
                </div>
                <div className="text-[12px] text-fg-3">
                  <span className="font-mono">{token.prefix}…</span> · created <span title={absoluteTime(token.created_at)}>{relativeTime(token.created_at)}</span> · {token.last_used_at ? `last used ${relativeTime(token.last_used_at)}` : 'never used'}
                </div>
              </div>
              {token.revoked_at ? null : (
                <Button
                  size="sm"
                  variant="danger"
                  onClick={async () => {
                    try {
                      await api.revokeToken(org.id, project.slug, token.id);
                      await mutate();
                      toast('Token revoked');
                    } catch (e) {
                      toast(describeError(e), 'bad');
                    }
                  }}
                >
                  Revoke
                </Button>
              )}
            </div>
          ))}
        </div>
      ) : null}
      <Dialog
        open={!!secret}
        onClose={() => setSecret(undefined)}
        title="Copy your token now"
        description="This is the only time it is shown. Parity stores a hash, not the token."
        width={520}
        footer={
          <>
            <Button
              variant="secondary"
              onClick={async () => {
                await navigator.clipboard.writeText(secret ?? '');
                toast('Copied');
              }}
            >
              Copy
            </Button>
            <Button variant="primary" onClick={() => setSecret(undefined)}>
              I have stored it
            </Button>
          </>
        }
      >
        <code className="block select-all break-all rounded-[var(--x-radius)] border border-line bg-surface p-3 font-mono text-[12px] text-fg">{secret}</code>
      </Dialog>
    </section>
  );
}

function Notifications({ project }: { project: ProjectListItem }) {
  const { org } = useWorkspace();
  const toast = useToast();
  const { data, error, mutate } = useApi<NotificationSubscriptionResponse>(paths.notifications(org.id, project.slug));
  return (
    <section className="space-y-4">
      <SectionTitle>Notifications</SectionTitle>
      {error ? <p className="text-[12.5px] text-bad">{describeError(error)}</p> : null}
      {!data && !error ? <Skeleton className="h-14 w-full" /> : null}
      {data ? (
        <div className="flex items-center justify-between gap-4 rounded-[var(--x-radius-lg)] border border-line px-3.5 py-3">
          <div className="min-w-0">
            <p className="text-[13px] text-fg">Email me when a run fails</p>
            <p className="text-[12px] leading-relaxed text-fg-3">
              {data.available ? `One message per failed run, to ${data.email}. Sign-in and invitation emails come from your identity provider, not from here.` : 'Run notification emails are part of the Team plan.'}
            </p>
          </div>
          <Button
            variant={data.subscribed ? 'secondary' : 'primary'}
            disabled={!data.available}
            onClick={async () => {
              try {
                await (data.subscribed ? api.unsubscribeRunFailed(org.id, project.slug) : api.subscribeRunFailed(org.id, project.slug));
                await mutate();
                toast(data.subscribed ? 'Unsubscribed' : 'Subscribed');
              } catch (e) {
                toast(describeError(e), 'bad');
              }
            }}
          >
            {data.subscribed ? 'Unsubscribe' : 'Subscribe'}
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function ProjectAudit({ project }: { project: ProjectListItem }) {
  const { org } = useWorkspace();
  const { data, error } = useApi<AuditResponse>(paths.projectAudit(org.id, project.slug, { limit: 100 }));
  return (
    <section className="space-y-4">
      <SectionTitle aside="Most recent first">Audit log</SectionTitle>
      <AuditTable data={data} error={error} />
    </section>
  );
}

function Settings() {
  const { project: slug } = useParams<{ project: string }>();
  const search = useSearchParams();
  const router = useRouter();
  const { org } = useWorkspace();
  const { data, error } = useApi<{ project: ProjectListItem }>(paths.project(org.id, slug));
  const requested = search.get('tab') as Tab | null;
  const [tab, setTab] = useState<Tab>(requested && TABS.includes(requested) ? requested : 'general');
  useEffect(() => {
    if (requested && TABS.includes(requested)) setTab(requested);
  }, [requested]);
  const project = data?.project;
  const admin = org.role === 'admin';
  useCrumbs([{ label: 'Projects', href: '/app' }, { label: project?.name ?? slug, href: `/app/projects/${slug}` }, { label: 'Settings' }]);

  if (error) {
    return (
      <div className="px-6">
        <EmptyState title={error.status === 404 ? 'Project not found' : 'Settings could not be loaded'} action={<Link href="/app" className={buttonClass('secondary')}>All projects</Link>}>
          {describeError(error)}
        </EmptyState>
      </div>
    );
  }
  return (
    <div className="mx-auto grid max-w-[980px] gap-8 px-5 py-6 md:grid-cols-[170px_minmax(0,1fr)]">
      <nav aria-label="Project settings" className="flex gap-0.5 overflow-x-auto md:flex-col">
        {TABS.map((id) => (
          <button
            key={id}
            type="button"
            aria-current={tab === id ? 'page' : undefined}
            onClick={() => {
              setTab(id);
              router.replace(`/app/projects/${slug}/settings?tab=${id}`, { scroll: false });
            }}
            className={`h-7 shrink-0 rounded-[5px] px-2 text-left text-[13px] ${tab === id ? 'bg-active font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg'}`}
          >
            {TAB_LABEL[id]}
          </button>
        ))}
      </nav>
      <div className="min-w-0">
        {!project ? (
          <div className="space-y-3">
            <Skeleton className="h-5 w-40" />
            <Skeleton className="h-32 w-full" />
          </div>
        ) : tab === 'general' ? (
          <General key={project.updated_at} project={project} admin={admin} />
        ) : tab === 'environments' ? (
          <Environments project={project} admin={admin} />
        ) : tab === 'policies' ? (
          <Policies project={project} admin={admin} />
        ) : tab === 'tokens' ? (
          <Tokens project={project} admin={admin} />
        ) : tab === 'notifications' ? (
          <Notifications project={project} />
        ) : (
          <ProjectAudit project={project} />
        )}
      </div>
    </div>
  );
}

export default function ProjectSettingsPage() {
  return (
    <Suspense>
      <Settings />
    </Suspense>
  );
}
