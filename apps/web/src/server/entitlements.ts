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
] as const;
export type Capability = (typeof CAPABILITIES)[number];

export interface PlanLimits {
  /** null = unlimited */
  max_projects: number | null;
  /** Retention applied when a project does not set its own. */
  default_retention_days: number;
  /** Upper bound for a project's retention. */
  max_retention_days: number;
}

export interface PlanDefinition {
  id: Plan;
  name: string;
  /** Display only; billing amounts live in the billing provider's prices. */
  price: { amount_usd: number; per: 'month' | 'seat_month' | null; proposed?: boolean };
  capabilities: readonly Capability[];
  limits: PlanLimits;
}

const PRO_CAPABILITIES: Capability[] = ['ingest', 'full_workspace', 'review', 'configurable_retention'];

export const PLAN_DEFINITIONS: Record<Plan, PlanDefinition> = {
  free: {
    id: 'free',
    name: 'Free',
    price: { amount_usd: 0, per: null },
    capabilities: ['ingest'],
    limits: { max_projects: 1, default_retention_days: 7, max_retention_days: 7 },
  },
  pro: {
    id: 'pro',
    name: 'Pro',
    price: { amount_usd: 9.99, per: 'month' },
    capabilities: PRO_CAPABILITIES,
    limits: { max_projects: null, default_retention_days: 90, max_retention_days: 365 },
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
      'run_notifications',
    ],
    limits: { max_projects: null, default_retention_days: 90, max_retention_days: 365 },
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
}

export function entitlementsFor(holder: PlanHolder): Entitlements {
  const plan = planOf(holder);
  const capabilities = Object.fromEntries(CAPABILITIES.map((c) => [c, can(plan, c)])) as Record<Capability, boolean>;
  return { plan, capabilities, limits: { ...PLAN_DEFINITIONS[plan].limits } };
}
