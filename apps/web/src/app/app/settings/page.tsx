'use client';

import { OrganizationProfile } from '@clerk/nextjs';
import { useRouter, useSearchParams } from 'next/navigation';
import { Suspense, useEffect, useState } from 'react';
import { Badge, Button, EmptyState, SectionTitle, Select, Skeleton, useToast } from '@x1991/ui';
import { useCrumbs } from '@/components/shell/app-shell';
import { AuditTable } from '@/components/workspace/audit-table';
import { api, paths } from '@/lib/api-client';
import type { AuditResponse, BillingResponse, MembersResponse, PlanId, PlanInfoDto, PolicySettings, Role, UsageMeterDto, UsageResponse } from '@/lib/api-types';
import { formatBytes } from '@/components/workspace/model';
import type { PolicyAction } from '@x1991/parity-report';
import { ROLES } from '@/lib/api-types';
import { describeError, PLAN_NAME, useApi, useWorkspace } from '@/lib/workspace/context';

const TABS = ['members', 'billing', 'usage', 'policies', 'audit'] as const;
type Tab = (typeof TABS)[number];
const TAB_LABEL: Record<Tab, string> = { members: 'Members', billing: 'Plan and billing', usage: 'Usage and limits', policies: 'Default policies', audit: 'Audit log' };

function Members() {
  const { org, me } = useWorkspace();
  const toast = useToast();
  const { data, error, mutate } = useApi<MembersResponse>(paths.members(org.id));
  const admin = org.role === 'admin';
  const canOverride = admin && org.entitlements.capabilities.team_members;
  return (
    <div className="space-y-8">
      <section className="space-y-4">
        <SectionTitle aside={data ? `${data.seats_used}${data.seats ? ` of ${data.seats} seats` : ' people'}` : undefined}>Roles in Parity</SectionTitle>
        <p className="max-w-xl text-[13px] leading-relaxed text-fg-2">
          People join and leave the organisation through the shared identity system, once for every x1991 Labs product. What they may do <em>in Parity</em> is set here and affects nothing else. By default organisation admins are Parity admins and everyone else is a member.
        </p>
        {error ? <p className="text-[12.5px] text-bad">{describeError(error)}</p> : null}
        {!data && !error ? <Skeleton className="h-24 w-full" /> : null}
        {data ? (
          <div className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
            {data.members.map((member) => (
              <div key={member.user_id} className="flex items-center justify-between gap-4 border-b border-line px-3.5 py-2.5 last:border-b-0">
                <div className="min-w-0">
                  <p className="truncate text-[13px] text-fg">
                    {member.name || member.email}
                    {member.user_id === me.user?.id ? <span className="ml-1.5 text-fg-3">you</span> : null}
                  </p>
                  <p className="truncate text-[12px] text-fg-3">
                    {member.email} · {member.provider_role.replace('org:', 'organisation ')}
                  </p>
                </div>
                <div className="flex shrink-0 items-center gap-2">
                  {member.overridden ? <Badge outline>overridden</Badge> : null}
                  <Select
                    aria-label={`Parity role for ${member.email}`}
                    value={member.role}
                    disabled={!canOverride || member.user_id === me.user?.id}
                    title={!admin ? 'Only admins change roles' : !org.entitlements.capabilities.team_members ? 'Per-person roles are part of the Team plan' : undefined}
                    className="w-[110px]"
                    onChange={async (event) => {
                      const role = event.target.value as Role;
                      try {
                        await (role === member.default_role ? api.resetMemberRole(org.id, member.user_id) : api.setMemberRole(org.id, member.user_id, role));
                        await mutate();
                        toast('Role updated');
                      } catch (e) {
                        toast(describeError(e), 'bad');
                      }
                    }}
                  >
                    {ROLES.map((role) => (
                      <option key={role} value={role}>
                        {role[0]!.toUpperCase() + role.slice(1)}
                      </option>
                    ))}
                  </Select>
                </div>
              </div>
            ))}
          </div>
        ) : null}
        <p className="text-[12px] leading-relaxed text-fg-3">Admins manage projects, tokens and billing. Members read runs and, on the Team plan, classify differences. Viewers read only. People appear here after their first visit.</p>
      </section>
      {me.auth_mode === 'clerk' ? (
        <section className="space-y-4">
          <SectionTitle>Organisation</SectionTitle>
          <p className="max-w-xl text-[13px] leading-relaxed text-fg-2">Invitations, membership and organisation details.</p>
          <OrganizationProfile routing="hash" appearance={{ elements: { rootBox: 'w-full', cardBox: 'w-full max-w-full shadow-none border border-[var(--x-line)]' } }} />
        </section>
      ) : (
        <p className="text-[12.5px] text-fg-3">This instance uses local development identities, so there is no organisation management here. With Clerk configured, invitations and membership are managed in this place.</p>
      )}
    </div>
  );
}

function price(plan: PlanInfoDto): string {
  if (plan.price.amount_usd === 0) return '$0';
  return `$${plan.price.amount_usd.toFixed(2)}${plan.price.per === 'seat_month' ? ' per seat / month' : ' / month'}`;
}

const PLAN_POINTS: Record<PlanId, string[]> = {
  free: ['One project', 'Seven days of history', 'Read-only review', 'The CLI and local reports are always free'],
  pro: ['Unlimited projects', '90 days of history, configurable to 365', 'Classify differences', 'Historical behavioural analysis'],
  team: ['Everything in Pro', 'Per-person roles and review by every member', 'Organisation default policies', 'Audit log and run notification emails'],
};

function Billing() {
  const { org, refresh } = useWorkspace();
  const toast = useToast();
  const search = useSearchParams();
  const { data, error, mutate } = useApi<BillingResponse>(paths.billing(org.id));
  const [busy, setBusy] = useState<string>();
  const admin = org.role === 'admin';

  useEffect(() => {
    if (search.get('checkout') === 'success') {
      toast('Plan updated');
      void mutate();
      void refresh();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const choose = async (plan: PlanId) => {
    if (!data) return;
    setBusy(plan);
    try {
      if (data.dev_plan_switch) {
        await api.setDevPlan(org.id, { plan });
        await Promise.all([mutate(), refresh()]);
        toast(`Switched to ${PLAN_NAME[plan]} (local billing)`);
      } else if (plan === 'free') {
        const { url } = await api.openBillingPortal(org.id, { return_path: '/app/settings?tab=billing' });
        window.location.assign(url);
      } else {
        const { url } = await api.startCheckout(org.id, { plan, return_path: '/app/settings?tab=billing' });
        window.location.assign(url);
      }
    } catch (e) {
      toast(describeError(e), 'bad');
    } finally {
      setBusy(undefined);
    }
  };

  if (error) return <p className="text-[12.5px] text-bad">{describeError(error)}</p>;
  if (!data) return <Skeleton className="h-48 w-full" />;
  return (
    <div className="space-y-6">
      <section className="space-y-4">
        <SectionTitle aside={data.subscription_status ?? undefined}>Plan</SectionTitle>
        <p className="text-[13px] text-fg-2">
          This workspace is on the <strong className="font-medium text-fg">{PLAN_NAME[data.plan]}</strong> plan
          {data.seats ? ` with ${data.seats} seat${data.seats === 1 ? '' : 's'} (${data.seats_used} in use)` : ''}.
          {data.current_period_end ? ` ${data.cancel_at_period_end ? 'Ends' : 'Renews'} ${new Date(data.current_period_end).toLocaleDateString('en', { dateStyle: 'medium' })}.` : ''}
        </p>
        <div className="grid gap-3 md:grid-cols-3">
          {data.plans.map((plan) => {
            const current = plan.id === data.plan;
            return (
              <div key={plan.id} className={`flex flex-col rounded-[var(--x-radius-lg)] border p-4 ${current ? 'border-fg-3' : 'border-line'}`}>
                <div className="flex items-center justify-between">
                  <h3 className="text-[13.5px] font-medium text-fg">{plan.name}</h3>
                  {current ? <Badge outline>current</Badge> : null}
                </div>
                <p className="tabular mt-1 text-[13px] text-fg-2">
                  {price(plan)}
                  {plan.price.proposed ? <span className="text-fg-3"> · proposed</span> : null}
                </p>
                <ul className="mt-3 flex-1 space-y-1.5 text-[12.5px] leading-snug text-fg-2">
                  {PLAN_POINTS[plan.id].map((point) => (
                    <li key={point} className="flex gap-2">
                      <span className="text-fg-3">–</span>
                      {point}
                    </li>
                  ))}
                </ul>
                {current ? null : (
                  <Button className="mt-4" variant={plan.id === 'free' ? 'secondary' : 'primary'} disabled={!admin || !!busy || (!data.dev_plan_switch && (!data.configured || (plan.id !== 'free' && !plan.purchasable) || (plan.id === 'free' && !data.has_customer)))} onClick={() => choose(plan.id)}>
                    {plan.id === 'free' ? 'Downgrade' : `Choose ${plan.name}`}
                  </Button>
                )}
              </div>
            );
          })}
        </div>
        {!admin ? <p className="text-[12.5px] text-fg-3">Only workspace admins can change the plan.</p> : null}
        {data.dev_plan_switch ? (
          <p className="text-[12.5px] leading-relaxed text-fg-3">Local billing is active: plans switch instantly and no payment provider is contacted. This mode is never available in production.</p>
        ) : !data.configured ? (
          <p className="text-[12.5px] leading-relaxed text-fg-3">
            {data.reason === 'live_keys_not_permitted' ? 'Billing is disabled: this build only accepts Stripe test-mode keys.' : 'Billing is not configured on this instance, so plans cannot be changed here yet.'}
          </p>
        ) : (
          <p className="text-[12.5px] leading-relaxed text-fg-3">Payments are handled by Stripe in test mode. No real charge is made.</p>
        )}
        {data.configured && data.has_customer && admin && !data.dev_plan_switch ? (
          <Button
            onClick={async () => {
              try {
                const { url } = await api.openBillingPortal(org.id, { return_path: '/app/settings?tab=billing' });
                window.location.assign(url);
              } catch (e) {
                toast(describeError(e), 'bad');
              }
            }}
          >
            Manage payment details and invoices
          </Button>
        ) : null}
      </section>
    </div>
  );
}

function Meter({ label, meter, format = (n: number) => n.toLocaleString('en'), hint }: { label: string; meter: UsageMeterDto; format?: (n: number) => string; hint?: string }) {
  const ratio = meter.limit ? Math.min(1, meter.used / meter.limit) : 0;
  const tone = meter.limit === null ? 'bg-fg-3' : ratio >= 1 ? 'bg-bad' : ratio >= 0.8 ? 'bg-warn' : 'bg-fg-2';
  return (
    <div className="border-b border-line px-3.5 py-3 last:border-b-0">
      <div className="flex items-baseline justify-between gap-4">
        <span className="text-[13px] text-fg">{label}</span>
        <span className="tabular text-[12.5px] text-fg-2">
          {format(meter.used)} <span className="text-fg-3">of {meter.limit === null ? 'unlimited' : format(meter.limit)}</span>
        </span>
      </div>
      <div className="mt-2 h-[3px] overflow-hidden rounded-full bg-hover" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={meter.limit ?? undefined} aria-valuenow={meter.used}>
        <div className={`h-full rounded-full ${tone}`} style={{ width: `${meter.limit === null ? 0 : Math.max(ratio * 100, meter.used > 0 ? 1.5 : 0)}%` }} />
      </div>
      <p className="mt-1.5 text-[12px] text-fg-3">
        {hint}
        {meter.resets_at ? `${hint ? ' ' : ''}Resets ${new Date(meter.resets_at).toLocaleString('en', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' })} UTC.` : ''}
      </p>
    </div>
  );
}

function Usage() {
  const { org } = useWorkspace();
  const { data, error } = useApi<UsageResponse>(paths.usage(org.id));
  if (error) return <p className="text-[12.5px] text-bad">{describeError(error)}</p>;
  if (!data) return <Skeleton className="h-56 w-full" />;
  return (
    <div className="space-y-6">
      <section className="space-y-4">
        <SectionTitle aside={`${PLAN_NAME[data.plan]} plan`}>Usage</SectionTitle>
        {!data.ingest_enabled ? <p className="rounded-[var(--x-radius)] border border-line bg-warn-soft px-3 py-2 text-[13px] text-fg">Uploads are switched off for this deployment. Runs made by the CLI are unaffected; they cannot be uploaded until this is lifted.</p> : null}
        <p className="max-w-xl text-[13px] leading-relaxed text-fg-2">Limits keep one workspace from exhausting the service. When one is reached the upload is refused with a clear message and nothing is dropped silently; comparisons themselves run on your machine and are never limited.</p>
        <div className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
          <Meter label="Runs uploaded today" meter={data.runs_per_day} />
          <Meter label="Runs uploaded this month" meter={data.runs_per_month} />
          <Meter label="Stored responses" meter={data.storage_bytes} format={formatBytes} hint={`${data.runs_stored.toLocaleString('en')} runs kept. Freed as runs pass their retention period or are deleted.`} />
          <Meter label="Notification emails today" meter={data.emails_per_day} />
          <Meter label="Projects" meter={data.projects} />
        </div>
      </section>
      <section className="space-y-3">
        <SectionTitle>Per-upload limits</SectionTitle>
        <dl className="grid max-w-md grid-cols-[minmax(0,1fr)_auto] gap-x-6 gap-y-1.5 text-[12.5px]">
          {(
            [
              ['Report size', formatBytes(data.limits.report_bytes)],
              ['Scenarios per run', data.limits.scenarios_per_run.toLocaleString('en')],
              ['Stored payload per scenario', formatBytes(data.limits.scenario_bytes)],
              ['Uploads per minute, per token', String(data.limits.ingest_per_minute_per_token)],
              ['Active tokens per project', data.limits.tokens_per_project === null ? 'unlimited' : String(data.limits.tokens_per_project)],
            ] as Array<[string, string]>
          ).map(([label, value]) => (
            <div key={label} className="contents">
              <dt className="text-fg-2">{label}</dt>
              <dd className="tabular text-right text-fg">{value}</dd>
            </div>
          ))}
        </dl>
      </section>
    </div>
  );
}

const POLICY_KEYS: Array<[keyof PolicySettings, string]> = [
  ['unexpected_changes', 'Behavioural changes'],
  ['environment_errors', 'Environment errors'],
  ['inconclusive', 'Inconclusive results'],
];

function DefaultPolicies() {
  const { org, refresh } = useWorkspace();
  const toast = useToast();
  const available = org.entitlements.capabilities.org_default_policy;
  const admin = org.role === 'admin';
  const [policy, setPolicy] = useState<PolicySettings>(org.default_policy ?? { unexpected_changes: 'fail', environment_errors: 'fail', inconclusive: 'warn' });
  if (!available) return <EmptyState title="Organisation default policies are part of the Team plan">Set once what should fail a check, and every new project starts from it.</EmptyState>;
  const save = async (value: PolicySettings | null) => {
    try {
      await api.updateOrg(org.id, { default_policy: value });
      await refresh();
      toast(value ? 'Default policies saved' : 'Default policies cleared');
    } catch (e) {
      toast(describeError(e), 'bad');
    }
  };
  return (
    <section className="space-y-4">
      <SectionTitle aside={org.default_policy ? 'in effect' : 'not set'}>Default policies</SectionTitle>
      <p className="max-w-xl text-[13px] leading-relaxed text-fg-2">New projects in this workspace start with these policies. Existing projects keep their own.</p>
      <div className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
        {POLICY_KEYS.map(([key, label]) => (
          <div key={key} className="flex items-center justify-between gap-4 border-b border-line px-3.5 py-2.5 last:border-b-0">
            <label htmlFor={`dp-${key}`} className="text-[13px] text-fg">
              {label}
            </label>
            <Select id={`dp-${key}`} value={policy[key]} disabled={!admin} onChange={(e) => setPolicy({ ...policy, [key]: e.target.value as PolicyAction })} className="w-[110px]">
              <option value="fail">Fail</option>
              <option value="warn">Warn</option>
              <option value="ignore">Ignore</option>
            </Select>
          </div>
        ))}
      </div>
      {admin ? (
        <div className="flex gap-2">
          <Button variant="primary" onClick={() => save(policy)}>
            Save defaults
          </Button>
          {org.default_policy ? <Button onClick={() => save(null)}>Clear</Button> : null}
        </div>
      ) : null}
    </section>
  );
}

function OrgAudit() {
  const { org } = useWorkspace();
  const { data, error } = useApi<AuditResponse>(paths.orgAudit(org.id, { limit: 100 }));
  return (
    <section className="space-y-4">
      <SectionTitle aside="Most recent first">Audit log</SectionTitle>
      <AuditTable data={data} error={error} />
    </section>
  );
}

function WorkspaceSettings() {
  const search = useSearchParams();
  const router = useRouter();
  const { org } = useWorkspace();
  const requested = search.get('tab') as Tab | null;
  const [tab, setTab] = useState<Tab>(requested && TABS.includes(requested) ? requested : 'members');
  useEffect(() => {
    if (requested && TABS.includes(requested)) setTab(requested);
  }, [requested]);
  useCrumbs([{ label: org.name }, { label: 'Settings' }]);
  return (
    <div className="mx-auto grid max-w-[980px] gap-8 px-5 py-6 md:grid-cols-[170px_minmax(0,1fr)]">
      <nav aria-label="Workspace settings" className="flex gap-0.5 overflow-x-auto md:flex-col">
        {TABS.map((id) => (
          <button
            key={id}
            type="button"
            aria-current={tab === id ? 'page' : undefined}
            onClick={() => {
              setTab(id);
              router.replace(`/app/settings?tab=${id}`, { scroll: false });
            }}
            className={`h-7 shrink-0 rounded-[5px] px-2 text-left text-[13px] ${tab === id ? 'bg-active font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg'}`}
          >
            {TAB_LABEL[id]}
          </button>
        ))}
      </nav>
      <div className="min-w-0">{tab === 'members' ? <Members /> : tab === 'billing' ? <Billing /> : tab === 'usage' ? <Usage /> : tab === 'policies' ? <DefaultPolicies /> : <OrgAudit />}</div>
    </div>
  );
}

export default function WorkspaceSettingsPage() {
  return (
    <Suspense>
      <WorkspaceSettings />
    </Suspense>
  );
}
