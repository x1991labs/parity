'use client';

import Link from 'next/link';
import { OrganizationList, OrganizationSwitcher, UserButton } from '@clerk/nextjs';
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import { Badge, Button, buttonClass, EmptyState, Skeleton } from '@x1991/ui';
import { AppShell, type NavGroup } from '@/components/shell/app-shell';
import { api, paths } from '@/lib/api-client';
import type { DevIdentityDto, MeResponse, ProjectsResponse } from '@/lib/api-types';
import { describeError, PLAN_NAME, useApi, WorkspaceContext } from '@/lib/workspace/context';

function Centered({ children }: { children: ReactNode }) {
  return <div className="flex min-h-dvh items-center justify-center bg-bg px-5 py-10">{children}</div>;
}

/** Local identity mode: pick one of the seeded development identities. Never available in production. */
function DevSignIn({ onDone }: { onDone: () => void }) {
  const { data, error } = useApi<{ identities: DevIdentityDto[] }>(paths.devIdentities());
  const [busy, setBusy] = useState<string>();
  const [failure, setFailure] = useState<string>();
  return (
    <Centered>
      <div className="w-full max-w-sm">
        <h1 className="text-[16px] font-semibold tracking-[-0.01em] text-fg">Development sign-in</h1>
        <p className="mt-1.5 text-[13px] leading-relaxed text-fg-2">
          This instance uses local identities (<code className="font-mono text-[12px]">PARITY_AUTH=local</code>). There are no passwords; choose who to be. Run <code className="font-mono text-[12px]">npm run seed</code> first to create the demo workspace.
        </p>
        <div className="mt-4 overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
          {error ? <p className="p-3 text-[13px] text-bad">{describeError(error)}</p> : null}
          {!data && !error ? <Skeleton className="m-3 h-20" /> : null}
          {data?.identities.map((identity) => (
            <button
              key={identity.key}
              type="button"
              disabled={!!busy}
              onClick={async () => {
                setBusy(identity.key);
                setFailure(undefined);
                try {
                  await api.devSignIn({ user: identity.key });
                  onDone();
                } catch (e) {
                  setFailure(describeError(e));
                  setBusy(undefined);
                }
              }}
              className="flex w-full items-center justify-between gap-3 border-b border-line px-3 py-2.5 text-left last:border-b-0 hover:bg-hover disabled:opacity-60"
            >
              <span className="min-w-0">
                <span className="block truncate text-[13px] text-fg">{identity.user.name || identity.user.email}</span>
                <span className="block truncate text-[12px] text-fg-3">
                  {identity.org.name} · {identity.parity_role}
                </span>
              </span>
              {identity.seeded ? null : <Badge outline>not seeded</Badge>}
            </button>
          ))}
        </div>
        {failure ? <p className="mt-2 text-[12.5px] text-bad">{failure}</p> : null}
      </div>
    </Centered>
  );
}

function NeedsOrganization({ me }: { me: MeResponse }) {
  return (
    <Centered>
      <div className="w-full max-w-md">
        <h1 className="text-[16px] font-semibold tracking-[-0.01em] text-fg">Choose a workspace</h1>
        <p className="mb-5 mt-1.5 text-[13px] leading-relaxed text-fg-2">A Parity workspace is an organisation. Projects, run history and reviews belong to it, and the people in it are managed in one place for every x1991 Labs product.</p>
        {me.auth_mode === 'clerk' ? (
          <OrganizationList hidePersonal afterSelectOrganizationUrl="/app" afterCreateOrganizationUrl="/app" />
        ) : (
          <p className="text-[13px] text-fg-2">This development identity has no organisation. Sign in as another identity.</p>
        )}
      </div>
    </Centered>
  );
}

export function WorkspaceShell({ children }: { children: ReactNode }) {
  const { data: me, error, mutate } = useApi<MeResponse>(paths.me());
  const org = me?.org ?? null;
  const { data: projects } = useApi<ProjectsResponse>(org ? paths.projects(org.id) : null);

  useEffect(() => {
    if (me && !me.user && me.auth_mode === 'clerk') window.location.assign('/sign-in?redirect_url=/app');
  }, [me]);

  const nav = useMemo<NavGroup[]>(
    () => [
      { items: [{ label: 'Projects', href: '/app', shortcut: ['G', 'P'] }] },
      ...(projects?.projects.length
        ? [
            {
              title: 'Projects',
              items: projects.projects.map((project) => ({
                label: project.name,
                href: `/app/projects/${project.slug}`,
                prefix: true,
                hint: project.unreviewed_changes > 0 ? String(project.unreviewed_changes) : undefined,
              })),
            },
          ]
        : []),
      { title: 'Workspace', items: [{ label: 'Settings', href: '/app/settings', prefix: true }] },
    ],
    [projects],
  );

  if (error) {
    return (
      <Centered>
        <EmptyState title="The workspace could not be loaded" action={<Button onClick={() => mutate()}>Try again</Button>}>
          {describeError(error)}
        </EmptyState>
      </Centered>
    );
  }
  if (!me || (!me.user && me.auth_mode === 'clerk')) {
    return (
      <Centered>
        <div className="w-64 space-y-2" aria-busy="true">
          <Skeleton className="h-4 w-1/2" />
          <Skeleton className="h-3 w-full" />
          <Skeleton className="h-3 w-4/5" />
        </div>
      </Centered>
    );
  }
  if (!me.user) return <DevSignIn onDone={() => mutate()} />;
  if (!org) return <NeedsOrganization me={me} />;

  const clerk = me.auth_mode === 'clerk';
  return (
    <WorkspaceContext.Provider value={{ me, user: me.user, org, refresh: () => mutate() }}>
      <AppShell
        home="/app"
        projectsHref="/app"
        nav={nav}
        workspace={
          clerk ? (
            <OrganizationSwitcher hidePersonal afterSelectOrganizationUrl="/app" afterCreateOrganizationUrl="/app" appearance={{ elements: { rootBox: 'w-full', organizationSwitcherTrigger: 'w-full justify-between px-1.5 py-1 text-[13px]' } }} />
          ) : (
            <div className="px-1">
              <div className="truncate text-[13px] font-medium text-fg">{org.name}</div>
              <div className="text-[11.5px] text-fg-3">{PLAN_NAME[org.plan]} plan</div>
            </div>
          )
        }
        account={
          clerk ? (
            <div className="flex items-center gap-2">
              <UserButton />
              <span className="min-w-0 truncate text-[12.5px] text-fg-2">{me.user.name || me.user.email}</span>
            </div>
          ) : (
            <div className="flex items-center justify-between gap-2">
              <span className="min-w-0">
                <span className="block truncate text-[12.5px] text-fg">{me.user.name || me.user.email}</span>
                <span className="block text-[11.5px] text-fg-3">{org.role} · local identity</span>
              </span>
              <button
                type="button"
                className={buttonClass('ghost', 'sm')}
                onClick={async () => {
                  await api.devSignOut();
                  mutate();
                }}
              >
                Switch
              </button>
            </div>
          )
        }
        banner={
          org.plan === 'free' ? (
            <span>
              Free plan: one project, seven days of history, read-only review.{' '}
              <Link href="/app/settings?tab=billing" className="x-link text-fg">
                See plans
              </Link>
            </span>
          ) : undefined
        }
      >
        {children}
      </AppShell>
    </WorkspaceContext.Provider>
  );
}
