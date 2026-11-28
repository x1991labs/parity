/**
 * Parity plans and entitlements.
 *
 * This is the ONLY module that maps a plan to capabilities and limits for
 * Parity. Billing infrastructure (customers, subscriptions) is shared across
 * x1991 products; what a plan *means* is decided here, per product.
 *
 * The local CLI is always free and needs no account; these plans only govern
 * the hosted service.
 */
import { config } from './env.ts';
import { HttpError } from './errors.ts';

export const PLANS = ['free', 'pro', 'team'] as const;
export type Plan = (typeof PLANS)[number];
export type ParityRole = 'admin' | 'member' | 'viewer';

export const CAPABILITIES = [
  /** Accept reports from CI tokens. */
  'ingest',
  /** Full comparison workspace (free is a read-only evaluation view). */
  'full_workspace',
  /** Classify differences (admins). */
  'review',
  /** Approval workflows: any member may review. */
  'review_by_members',
  /** Parity-specific role overrides per person. */
  'team_members',
  /** Organisation-wide default policy for new projects. */
  'org_default_policy',
  /** Read the audit log. */
  'audit_log',
  /** Configure run retention per project. */
  'configurable_retention',
  /** Email when a run fails. */
  'run_notifications',
  /**
   * May reserve managed (cloud) execution. This is the plan half of the gate;
   * the deployment half is PARITY_MANAGED_EXECUTION (gates.ts). Managed
   * execution is built and tested locally and is not available anywhere:
   * no executor is provisioned and the gate is shut.
   */
  'managed_execution',
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface PlanLimits {
  /** null = unlimited */
  max_projects: number | null;
  /** Retention applied when a project does not set its own. */
  default_retention_days: number;
  /** Upper bound for a project's retention. */
  max_retention_days: number;
  /** People in the workspace. null = as many as there are seats. NOT ENFORCED (see NAMED_ENTITLEMENTS). */
  max_seats: number | null;
  /** Days the CI integration is included before a paid plan is needed; null = no time limit. NOT ENFORCED. */
  ci_trial_days: number | null;
}

/**
 * Managed execution limits of a plan, in integer micro-dollars and seconds.
 * Defaults below; each can be overridden per deployment with
 * PARITY_MANAGED_<PLAN>_<NAME>, e.g. PARITY_MANAGED_PRO_MAX_RUN_SECONDS=600.
 * The values are provisional until the rate has been benchmarked.
 */
export interface ManagedExecutionLimits {
  /** Monthly hard spending limit a workspace starts with until it sets its own. */
  default_spend_limit_micro_usd: number;
  /** The highest monthly hard limit a workspace on this plan may set. */
  max_spend_limit_micro_usd: number;
  /** Longest a single run may execute; a reservation never holds more than this. */
  max_run_seconds: number;
}

export const MANAGED_LIMIT_NAMES = ['default_spend_limit_micro_usd', 'max_spend_limit_micro_usd', 'max_run_seconds'] as const;

const USD = 1_000_000;

export const MANAGED_EXECUTION_LIMITS: Record<Plan, ManagedExecutionLimits> = {
  // Free has no general-purpose managed execution: nothing to configure.
  free: { default_spend_limit_micro_usd: 0, max_spend_limit_micro_usd: 0, max_run_seconds: 0 },
  // $5 a month until the workspace chooses otherwise: about 27 runner-hours at the provisional rate.
  pro: { default_spend_limit_micro_usd: 5 * USD, max_spend_limit_micro_usd: 100 * USD, max_run_seconds: 900 },
  team: { default_spend_limit_micro_usd: 5 * USD, max_spend_limit_micro_usd: 500 * USD, max_run_seconds: 900 },
};

const MB = 1024 * 1024;
const GB = 1024 * MB;

/**
 * Usage quotas of a plan (null = unlimited). These are the spending
 * safeguards: every one bounds something that costs money or space on the
 * hosting side. Defaults are in PLAN_QUOTAS; each can be overridden per
 * deployment with PARITY_QUOTA_<PLAN>_<NAME> (a number, or `unlimited`).
 */
export interface PlanQuotas {
  /** Reports accepted per UTC day, per organisation. */
  runs_per_day: number | null;
  /** Reports accepted per UTC calendar month, per organisation. */
  runs_per_month: number | null;
  /** Encrypted artifact bytes stored at once (R2), per organisation. */
  storage_bytes: number | null;
  /** Scenario rows stored at once (PostgreSQL), per organisation. */
  scenarios_stored: number | null;
  /** Active (not revoked) tokens per project. */
  tokens_per_project: number | null;
  /** Notification emails sent per UTC day, per organisation. */
  emails_per_day: number | null;
}

export const QUOTA_NAMES = ['runs_per_day', 'runs_per_month', 'storage_bytes', 'scenarios_stored', 'tokens_per_project', 'emails_per_day'] as const;
export type QuotaName = (typeof QUOTA_NAMES)[number];

export const PLAN_QUOTAS: Record<Plan, PlanQuotas> = {
  free: { runs_per_day: 25, runs_per_month: 300, storage_bytes: 250 * MB, scenarios_stored: 50_000, tokens_per_project: 2, emails_per_day: 10 },
  pro: { runs_per_day: 300, runs_per_month: 5_000, storage_bytes: 5 * GB, scenarios_stored: 2_000_000, tokens_per_project: 10, emails_per_day: 50 },
  team: { runs_per_day: 1_000, runs_per_month: 20_000, storage_bytes: 25 * GB, scenarios_stored: 10_000_000, tokens_per_project: 25, emails_per_day: 200 },
};

export interface PlanDefinition {
  id: Plan;
  name: string;
  /** Display only; billing amounts live in the billing provider's prices. */
  price: { amount_usd: number; per: 'month' | 'seat_month' | null; proposed?: boolean };
  capabilities: readonly Capability[];
  limits: PlanLimits;
}

const PRO_CAPABILITIES: Capability[] = ['ingest', 'full_workspace', 'review', 'configurable_retention', 'run_notifications', 'managed_execution'];

export const PLAN_DEFINITIONS: Record<Plan, PlanDefinition> = {
  free: {
    id: 'free',
    name: 'Free',
    price: { amount_usd: 0, per: null },
    capabilities: ['ingest'],
    limits: { max_projects: 1, default_retention_days: 7, max_retention_days: 7, max_seats: 1, ci_trial_days: 14 },
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    price: { amount_usd: 9.99, per: 'month' },
    capabilities: PRO_CAPABILITIES,
    limits: { max_projects: null, default_retention_days: 90, max_retention_days: 365, max_seats: 1, ci_trial_days: null },
  },
  team: {
    id: 'team',
    name: 'Team',
    price: { amount_usd: 19.99, per: 'seat_month', proposed: true },
    capabilities: [
      ...PRO_CAPABILITIES,
      'review_by_members',
      'team_members',
      'org_default_policy',
      'audit_log',
    ],
    limits: { max_projects: null, default_retention_days: 90, max_retention_days: 365, max_seats: null, ci_trial_days: null },
  },
};

type PlanHolder = Plan | string | { plan: string };

export function planOf(holder: PlanHolder): Plan {
  const raw = typeof holder === 'string' ? holder : holder.plan;
  return (PLANS as readonly string[]).includes(raw) ? (raw as Plan) : 'free';
}

export function can(holder: PlanHolder, capability: Capability): boolean {
  return PLAN_DEFINITIONS[planOf(holder)].capabilities.includes(capability);
}

export function limitsFor(holder: PlanHolder): PlanLimits {
  return PLAN_DEFINITIONS[planOf(holder)].limits;
}

/** Effective quotas of a plan: the defaults with this deployment's environment overrides applied. */
export function quotasFor(holder: PlanHolder): PlanQuotas {
  const plan = planOf(holder);
  const defaults = PLAN_QUOTAS[plan];
  return Object.fromEntries(QUOTA_NAMES.map((name) => [name, config.quotaOverride(plan, name, defaults[name])])) as unknown as PlanQuotas;
}

/** Effective managed execution limits of a plan (defaults with this deployment's overrides). */
export function managedLimitsFor(holder: PlanHolder): ManagedExecutionLimits {
  const plan = planOf(holder);
  const defaults = MANAGED_EXECUTION_LIMITS[plan];
  // A plan without the capability has nothing to override: Free stays at zero whatever the environment says.
  if (!can(plan, 'managed_execution')) return { ...defaults };
  return Object.fromEntries(MANAGED_LIMIT_NAMES.map((name) => [name, config.managedOverride(plan, name, defaults[name])])) as unknown as ManagedExecutionLimits;
}

// ---- what the plans name, and what stands behind each name -------------------------

/**
 * Every entitlement the owner's plan definitions name (28 November 2026), the
 * plans that include it, and whether anything in this repository implements
 * it. `implemented: false` means the name is a commitment on a price list and
 * nothing more: no code grants it, no code withholds it. Do not describe those
 * as available anywhere. Pinned by tests/entitlements.test.ts.
 */
export interface NamedEntitlement {
  id: string;
  name: string;
  plans: readonly Plan[];
  implemented: boolean;
  /** What enforces it, or what is missing. */
  basis: string;
}

export const NAMED_ENTITLEMENTS: readonly NamedEntitlement[] = [
  { id: 'local_comparisons', name: 'Manual local comparisons', plans: ['free', 'pro', 'team'], implemented: true, basis: 'The CLI. No account, no entitlement check, never withheld.' },
  { id: 'interactive_reports', name: 'Interactive reports', plans: ['free', 'pro', 'team'], implemented: true, basis: 'The local HTML report and the hosted run view (read-only on Free: capability full_workspace).' },
  { id: 'limited_history', name: 'Limited history', plans: ['free'], implemented: true, basis: 'limits.max_retention_days = 7, enforced by the retention purge.' },
  { id: 'ci_trial', name: 'Time-limited CI integration trial', plans: ['free'], implemented: false, basis: 'limits.ci_trial_days = 14 is configuration only. Free workspaces ingest from CI with no time limit today (capability ingest); nothing starts, counts or ends a trial.' },
  { id: 'continuous_ci', name: 'Continuous CI integration', plans: ['pro', 'team'], implemented: true, basis: 'Capability ingest plus the Pro and Team run quotas. (Free also has ingest until the trial is enforced.)' },
  { id: 'managed_execution', name: 'Managed execution access', plans: ['pro', 'team'], implemented: false, basis: 'Capability managed_execution gates destination verification, admission and reservations; the control plane (server/managed) and the executor (crates/parity-executor) exist and are tested locally. No executor is provisioned and the deployment gate is shut, so nothing can be run: the access leads nowhere yet.' },
  { id: 'scheduled_comparisons', name: 'Scheduled comparisons', plans: ['pro', 'team'], implemented: false, basis: 'No scheduler, no capability, no data model.' },
  { id: 'extended_history', name: 'Extended history', plans: ['pro', 'team'], implemented: true, basis: 'limits.default_retention_days = 90, configurable up to 365 (capability configurable_retention).' },
  { id: 'notifications', name: 'Notifications', plans: ['pro', 'team'], implemented: true, basis: 'Capability run_notifications: email to subscribers when a run fails. That one event only.' },
  { id: 'automation', name: 'Automation', plans: ['pro', 'team'], implemented: false, basis: 'Nothing beyond CI ingestion and the failed-run email: no webhooks out, no pull-request annotations from the hosted service, no rules.' },
  { id: 'single_user', name: 'One user (Pro)', plans: ['pro'], implemented: false, basis: 'limits.max_seats = 1 is configuration only. Membership comes from Clerk and is not capped; seat enforcement is open (REMEDIATION C3).' },
  { id: 'shared_workspaces', name: 'Shared workspaces', plans: ['team'], implemented: false, basis: 'Every plan can already have several members (a workspace is a Clerk organisation). Nothing restricts sharing to Team, so it is not yet a Team entitlement.' },
  { id: 'review_workflows', name: 'Review and approval workflows', plans: ['team'], implemented: true, basis: 'Capability review_by_members: any member classifies differences (admins only on Pro). Scoped decisions and history exist; there is no multi-step approval or required-reviewer rule.' },
  { id: 'organization_policies', name: 'Organization policies', plans: ['team'], implemented: true, basis: 'Capability org_default_policy: one default policy for new projects.' },
  { id: 'roles_permissions', name: 'Roles and permissions', plans: ['team'], implemented: true, basis: 'Capability team_members: per-person admin / member / viewer overrides.' },
  { id: 'audit_history', name: 'Audit history', plans: ['team'], implemented: true, basis: 'Capability audit_log: the append-only audit log is readable.' },
];

export const unimplementedEntitlements = (): NamedEntitlement[] => NAMED_ENTITLEMENTS.filter((e) => !e.implemented);

/** Cheapest plan that grants the capability. */
export function requiredPlanFor(capability: Capability): Plan {
  return PLANS.find((p) => PLAN_DEFINITIONS[p].capabilities.includes(capability)) ?? 'team';
}

export function planRequired(requiredPlan: Plan, message: string, extra: Record<string, unknown> = {}): HttpError {
  return new HttpError(402, 'plan_required', message, { required_plan: requiredPlan, ...extra });
}

export function requireCapability(holder: PlanHolder, capability: Capability): void {
  if (can(holder, capability)) return;
  const required = requiredPlanFor(capability);
  throw planRequired(required, `This requires the ${PLAN_DEFINITIONS[required].name} plan.`, {
    capability,
    current_plan: planOf(holder),
  });
}

/** Effective retention for a project: its own setting bounded by the plan. */
export function effectiveRetentionDays(holder: PlanHolder, projectRetentionDays: number | null): number {
  const limits = limitsFor(holder);
  return Math.min(projectRetentionDays ?? limits.default_retention_days, limits.max_retention_days);
}

/** Whether a person with Parity role `role` may classify differences on this plan. */
export function canReview(holder: PlanHolder, role: string | null): boolean {
  if (!can(holder, 'review')) return false;
  if (role === 'admin') return true;
  return role === 'member' && can(holder, 'review_by_members');
}

/** Default Parity role for a Clerk organisation role. Overrides live in parity.member_roles. */
export function defaultRoleFor(providerRole: string | null | undefined): ParityRole {
  return providerRole === 'org:admin' || providerRole === 'admin' ? 'admin' : 'member';
}

export interface Entitlements {
  plan: Plan;
  capabilities: Record<Capability, boolean>;
  limits: PlanLimits;
  quotas: PlanQuotas;
}

export function entitlementsFor(holder: PlanHolder): Entitlements {
  const plan = planOf(holder);
  const capabilities = Object.fromEntries(CAPABILITIES.map((c) => [c, can(plan, c)])) as Record<Capability, boolean>;
  return { plan, capabilities, limits: { ...PLAN_DEFINITIONS[plan].limits }, quotas: quotasFor(plan) };
}
