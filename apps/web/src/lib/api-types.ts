/**
 * Request/response shapes of the hosted API, shared by the server and the UI.
 * Types only (plus a few literal lists) — safe to import from client code.
 */
import type {
  ComparisonConfig,
  Outcome,
  PolicyAction,
  PolicyResult,
  ScenarioResult,
} from '@x1991/parity-report';

// ---- errors ----------------------------------------------------------------

export interface ApiErrorBody {
  error: {
    code: string;
    message: string;
    /** Present on `plan_required` (HTTP 402). */
    required_plan?: PlanId;
    capability?: string;
    current_plan?: PlanId;
    /** Present on `rate_limited` (HTTP 429), seconds. */
    retry_after?: number;
    /** Present on `invalid_request`: zod-style issue list. */
    issues?: { path: string; message: string }[];
    /** Present on `quota_exceeded` (HTTP 402 for an organisation quota, 503 for a deployment-wide cap). */
    quota?: QuotaId;
    /** `quota_exceeded`: the limit that was hit. */
    limit?: number | string;
    /** `quota_exceeded`: usage counted against the limit when the request was refused. */
    used?: number;
    /** `quota_exceeded`: ISO time at which the window resets; null for quotas that do not reset (storage, tokens). */
    resets_at?: string | null;
    /** `quota_exceeded`: whose quota it is. */
    scope?: 'organization' | 'deployment';
    [key: string]: unknown;
  };
}

// ---- plans -----------------------------------------------------------------

export type PlanId = 'free' | 'pro' | 'team';
/** Parity role (product-specific). Derived from the Clerk role unless overridden per person. */
export type Role = 'admin' | 'member' | 'viewer';
export const ROLES: Role[] = ['admin', 'member', 'viewer'];

export type CapabilityId =
  | 'ingest'
  | 'full_workspace'
  | 'review'
  | 'review_by_members'
  | 'team_members'
  | 'org_default_policy'
  | 'audit_log'
  | 'configurable_retention'
  | 'run_notifications'
  | 'managed_execution';

/** Usage quotas of a plan. null = unlimited. */
export interface PlanQuotasDto {
  /** Reports accepted per UTC day. */
  runs_per_day: number | null;
  /** Reports accepted per UTC calendar month. */
  runs_per_month: number | null;
  /** Encrypted artifact bytes stored at once. */
  storage_bytes: number | null;
  /** Scenario rows stored at once (all runs of the organisation). */
  scenarios_stored: number | null;
  /** Active tokens per project. */
  tokens_per_project: number | null;
  /** Notification emails per UTC day. */
  emails_per_day: number | null;
}

/** Every quota a `quota_exceeded` error can name. */
export type QuotaId = keyof PlanQuotasDto | 'global_ingest_per_day' | 'global_emails_per_day';

export interface EntitlementsDto {
  plan: PlanId;
  capabilities: Record<CapabilityId, boolean>;
  limits: {
    /** null = unlimited */
    max_projects: number | null;
    default_retention_days: number;
    max_retention_days: number;
    /** People in the workspace. null = as many as there are seats. Not enforced yet. */
    max_seats?: number | null;
    /** Days the CI integration is included before a paid plan is needed. null = no time limit. Not enforced yet. */
    ci_trial_days?: number | null;
  };
  /** Usage quotas of the plan as configured on this deployment. */
  quotas?: PlanQuotasDto;
}

// ---- auth ------------------------------------------------------------------

export interface UserDto {
  /** Clerk user id (`user_…`). */
  id: string;
  email: string;
  name: string;
}

export interface PolicySettings {
  unexpected_changes: PolicyAction;
  environment_errors: PolicyAction;
  inconclusive: PolicyAction;
}

/** The active organisation (= Parity workspace) as the current user sees it. */
export interface OrgDto {
  /** Clerk organisation id (`org_…`). */
  id: string;
  slug: string;
  name: string;
  /** The current user's Parity role here. */
  role: Role;
  plan: PlanId;
  subscription_status: string | null;
  seats: number | null;
  entitlements: EntitlementsDto;
  /** Whether the current user may classify differences here (plan + role). */
  can_review: boolean;
  default_policy: PolicySettings | null;
}

export type AuthMode = 'clerk' | 'local';
export type BillingProviderId = 'stripe' | 'local' | 'none';

export interface FeaturesDto {
  billing: { provider: BillingProviderId; configured: boolean };
  /** Present when browser analytics may be initialised (public project key). */
  analytics: { provider: 'posthog'; key: string; host: string } | null;
  /** The `/api/dev/*` identity switcher is available (local auth mode). */
  dev_identities: boolean;
}

export interface MeResponse {
  /** null when nobody is signed in. */
  user: UserDto | null;
  auth_mode: AuthMode;
  /** The active organisation, or null (prompt to create / select one in Clerk). */
  org: OrgDto | null;
  features: FeaturesDto;
}

/** Local auth mode only. */
export interface DevSessionRequest {
  /** Seeded identity key (`admin` | `member` | `viewer` | `outsider`) or any fake `user_…` id. */
  user: string;
  email?: string;
  name?: string;
  /** Fake `org_…` id; null = no active organisation. Defaults to the seeded identity's organisation. */
  org?: string | null;
  org_slug?: string;
  org_name?: string;
  /** Clerk-style organisation role. */
  role?: 'org:admin' | 'org:member';
}
export interface DevIdentityDto {
  key: string;
  user: UserDto;
  org: { id: string; slug: string; name: string };
  provider_role: string;
  parity_role: Role;
  /** The seed script has created this identity's organisation. */
  seeded: boolean;
}
export interface DevIdentitiesResponse {
  identities: DevIdentityDto[];
}

// ---- organisation settings & members ------------------------------------------

export interface UpdateOrgRequest {
  /** Requires the `org_default_policy` capability; null clears it. */
  default_policy: PolicySettings | null;
}

/** A person known in the organisation. Membership itself is managed in Clerk. */
export interface MemberDto {
  user_id: string;
  email: string;
  name: string;
  /** Role in Clerk, e.g. `org:admin`. */
  provider_role: string;
  /** Parity role that follows from the Clerk role. */
  default_role: Role;
  /** Effective Parity role (override, else default). */
  role: Role;
  overridden: boolean;
  first_seen_at: string;
}
export interface MembersResponse {
  members: MemberDto[];
  seats: number | null;
  seats_used: number;
}
export interface SetMemberRoleRequest {
  role: Role;
}

// ---- notifications ----------------------------------------------------------

export interface NotificationSubscriptionResponse {
  event: 'run_failed';
  subscribed: boolean;
  /** Address notifications go to (the subscriber's address at subscription time). */
  email: string;
  /** The plan includes run notifications. */
  available: boolean;
}

// ---- projects --------------------------------------------------------------

export interface EnvironmentMeta {
  label?: string;
  url?: string;
  notes?: string;
}
/** Metadata only. The server never calls these URLs. */
export interface ProjectEnvironments {
  baseline: EnvironmentMeta;
  candidate: EnvironmentMeta;
}

export interface ProjectDto {
  id: string;
  org_id: string;
  name: string;
  slug: string;
  repository_url: string | null;
  description: string;
  environments: ProjectEnvironments;
  policy: PolicySettings;
  /** Project setting; null = plan default. */
  retention_days: number | null;
  /** What is actually enforced (bounded by the plan). */
  effective_retention_days: number;
  created_at: string;
  updated_at: string;
}

export interface ProjectListItem extends ProjectDto {
  run_count: number;
  latest_run: RunSummaryDto | null;
  /** Differences in the latest run with no classification in that run's scope. */
  unreviewed_changes: number;
}
export interface ProjectsResponse {
  projects: ProjectListItem[];
}
export interface CreateProjectRequest {
  name: string;
  slug?: string;
  repository_url?: string | null;
  description?: string;
  environments?: Partial<ProjectEnvironments>;
  policy?: Partial<PolicySettings>;
  retention_days?: number | null;
}
export type UpdateProjectRequest = Partial<CreateProjectRequest>;

// ---- tokens ----------------------------------------------------------------

export interface TokenDto {
  id: string;
  name: string;
  /** First characters of the token, for recognition only. */
  prefix: string;
  scope: 'ingest';
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}
export interface TokensResponse {
  tokens: TokenDto[];
}
export interface CreateTokenRequest {
  name: string;
}
export interface CreateTokenResponse {
  token: TokenDto;
  /** Plaintext credential. Returned exactly once. */
  secret: string;
}

// ---- runs ------------------------------------------------------------------

export type Verdict = 'pass' | 'fail';

/** What a run showed beyond its counts. Absent parts were not reported by the engine that produced the run. */
export interface RunCoverage {
  /** How the unchanged scenarios break down; the four add up to `summary.unchanged`. */
  matched?: { success: number; expected_error: number; unsettled_error: number; unexpected_error: number };
  /** Whether both environments started from the same state, as far as the configured probes show. */
  state?: { status: 'not_needed' | 'prepared' | 'equivalent' | 'differs' | 'failed' | 'not_verified'; message?: string };
  /** How much of the responses the uploaded copy carries. */
  shared?: 'full' | 'differences' | 'outline';
}

export interface RunSummaryDto {
  id: string;
  project_id: string;
  /** `run.id` from the report. */
  report_run_id: string;
  verdict: Verdict;
  exit_code: number;
  summary: {
    total: number;
    unchanged: number;
    changed: number;
    errors: number;
    inconclusive: number;
    skipped: number;
    differences: number;
    requests: number;
    matched?: NonNullable<RunCoverage['matched']>;
  };
  seed: number;
  baseline: { url: string; revision: string | null };
  candidate: { url: string; revision: string | null };
  pull_request: number | null;
  repository: string | null;
  ref: string | null;
  /** Only ever an http(s) URL. */
  workflow_run_url: string | null;
  config_fingerprint: string;
  tool_version: string;
  started_at: string;
  finished_at: string | null;
  duration_ms: number;
  cancelled: boolean;
  dry_run: boolean;
  created_at: string;
  coverage: RunCoverage | null;
}

export interface RunsResponse {
  runs: RunSummaryDto[];
  next_cursor: string | null;
}

export type Classification = 'unreviewed' | 'regression' | 'intentional' | 'nondeterministic';
export const CLASSIFICATIONS: Classification[] = ['unreviewed', 'regression', 'intentional', 'nondeterministic'];

/** Per-scenario counts of difference classifications in THIS run's scope. */
export interface ReviewRollup {
  total: number;
  unreviewed: number;
  regression: number;
  intentional: number;
  nondeterministic: number;
}

/** Light scenario row. Kept lean: run detail returns thousands of these. */
export interface ScenarioRowDto {
  /** Hosted row id (`scn_…`), used in URLs. */
  id: string;
  /** Scenario id from the report; stable across runs. */
  scenario_id: string;
  name: string;
  outcome: Outcome;
  reason_code: string | null;
  source: { kind: string; operation: string | null; variation: string | null };
  tags: string[];
  difference_count: number;
  mutating: boolean;
  duration_ms: number;
  step_count: number;
  /** Bodies were stripped on ingestion because the scenario exceeded the size limit. */
  truncated: boolean;
  /** null when the scenario has no differences. */
  review: ReviewRollup | null;
}

export interface RunDetailResponse {
  run: RunSummaryDto;
  project: { id: string; org_id: string; name: string; slug: string; repository_url: string | null };
  policy: PolicyResult;
  comparison: ComparisonConfig;
  /** Every scenario, or the first N by position when requested with `?limit=N`. */
  scenarios: ScenarioRowDto[];
  /** True when `?limit=N` left rows out. */
  scenarios_truncated: boolean;
  /** Covers the whole run, also when `scenarios` is a slice. */
  review: ReviewRollup;
  /** Whether the current user may classify differences (plan + role). */
  can_review: boolean;
}

export interface ReviewDto {
  scenario_id: string;
  difference_id: string;
  classification: Exclude<Classification, 'unreviewed'>;
  note: string;
  reviewed_by: { id: string | null; email: string | null };
  reviewed_at: string;
}

/**
 * A classification of the same (scenario, difference) made under a DIFFERENT
 * scope (other revisions or comparison configuration). A suggestion only: it
 * never changes the effective classification.
 */
export interface PriorClassification {
  classification: Exclude<Classification, 'unreviewed'>;
  note: string;
  reviewed_by: { id: string | null; email: string | null };
  reviewed_at: string;
  baseline_revision: string | null;
  candidate_revision: string | null;
  config_fingerprint: string;
  /** Which parts of the scope differ from the run being viewed. */
  differs: ('baseline_revision' | 'candidate_revision' | 'config_fingerprint')[];
}

export interface DifferenceReviewState {
  difference_id: string;
  classification: Classification;
  review: ReviewDto | null;
  prior: PriorClassification[];
}

export interface ScenarioDetailResponse {
  run: RunSummaryDto;
  scenario: ScenarioRowDto;
  /** Decrypted full result from the report (untrusted strings!). */
  result: ScenarioResult;
  /** One entry per difference in the scenario, keyed by difference id. */
  reviews: Record<string, DifferenceReviewState>;
  can_review: boolean;
}

export interface RunReviewsResponse {
  scope: {
    project_id: string;
    baseline_revision: string | null;
    candidate_revision: string | null;
    config_fingerprint: string;
  };
  reviews: ReviewDto[];
  rollup: ReviewRollup;
}

export interface PutReviewRequest {
  /** Scenario id from the report (not the `scn_…` row id). */
  scenario_id: string;
  difference_id: string;
  classification: Classification;
  note?: string;
}
export interface BulkReviewRequest {
  items: PutReviewRequest[];
}
export interface PutReviewsResponse {
  /** Effective state of every item in the request, in order. */
  results: { scenario_id: string; difference_id: string; classification: Classification; changed: boolean }[];
  rollup: ReviewRollup;
}

// ---- audit -----------------------------------------------------------------

export interface AuditEntryDto {
  id: string;
  org_id: string | null;
  project_id: string | null;
  actor: { user_id: string | null; email: string | null; token_id: string | null };
  action: string;
  target: { type: string | null; id: string | null };
  metadata: Record<string, unknown>;
  ip: string | null;
  created_at: string;
}
export interface AuditResponse {
  entries: AuditEntryDto[];
  next_cursor: string | null;
}

// ---- billing ---------------------------------------------------------------

export interface PlanInfoDto {
  id: PlanId;
  name: string;
  price: { amount_usd: number; per: 'month' | 'seat_month' | null; proposed?: boolean };
  entitlements: EntitlementsDto;
  /** Can be bought here (a price is configured, or the local provider is active). */
  purchasable: boolean;
}

export interface BillingResponse {
  provider: BillingProviderId;
  /** Checkout can be started (Stripe configured with permitted test keys, or the local provider). */
  configured: boolean;
  /** Why billing is unavailable, when it is not configured. */
  reason: 'missing_configuration' | 'live_keys_not_permitted' | 'billing_disabled' | null;
  /** The local plan switch (`setDevPlan`) is available. */
  dev_plan_switch: boolean;
  plan: PlanId;
  subscription_status: string | null;
  seats: number | null;
  /** People known in the organisation. */
  seats_used: number;
  current_period_end: string | null;
  cancel_at_period_end: boolean;
  has_customer: boolean;
  plans: PlanInfoDto[];
}
export interface CheckoutRequest {
  plan: 'pro' | 'team';
  /** Team only. Defaults to the number of known members. */
  seats?: number;
  /** App-relative path to return to. */
  return_path?: string;
}
export interface PortalRequest {
  return_path?: string;
}
export interface RedirectResponse {
  url: string;
}
export interface DevPlanRequest {
  plan: PlanId;
  seats?: number;
}

// ---- usage -------------------------------------------------------------------

/** One metered quantity: what is used, what is allowed, and when the window resets. */
export interface UsageMeterDto {
  used: number;
  /** null = unlimited */
  limit: number | null;
  /** ISO time the window resets; null for quantities that do not reset (storage, projects). */
  resets_at: string | null;
}

/** `GET /api/orgs/:org/usage` — current usage against the plan's quotas. */
export interface UsageResponse {
  plan: PlanId;
  /** False when ingestion is switched off for the whole deployment (`PARITY_INGEST_DISABLED`). */
  ingest_enabled: boolean;
  runs_per_day: UsageMeterDto;
  runs_per_month: UsageMeterDto;
  /** Encrypted artifact bytes currently stored. */
  storage_bytes: UsageMeterDto;
  /** Scenarios currently stored across all runs. */
  scenarios_stored: UsageMeterDto;
  emails_per_day: UsageMeterDto;
  projects: UsageMeterDto;
  /** Runs currently stored (not a quota; shown next to storage). */
  runs_stored: number;
  /** Per-request and per-resource limits that are not metered over time. */
  limits: {
    tokens_per_project: number | null;
    scenarios_per_run: number;
    report_bytes: number;
    scenario_bytes: number;
    ingest_per_minute_per_token: number;
  };
}

// ---- ingestion -------------------------------------------------------------

export interface IngestResponse {
  run: { id: string; url: string };
  duplicate: boolean;
}

// ---- managed execution usage (the x1991 usage ledger) ---------------------------
// All money is integer micro-dollars (1 USD = 1,000,000). Managed execution is
// not built: these describe the accounting that will meter it.

export interface UsageCreditDto {
  id: string;
  amount_micro_usd: number;
  remaining_micro_usd: number;
  expires_at: string | null;
  expired: boolean;
  granted_at: string;
  reason: string;
}

/** `GET /api/orgs/:org/managed-usage` */
export interface ManagedUsageResponse {
  product: string;
  meter: string;
  /** The deployment switch (PARITY_MANAGED_EXECUTION). */
  service_enabled: boolean;
  /** Whether the workspace's plan includes managed execution. */
  plan_includes: boolean;
  plan: PlanId;
  rate: { micro_usd_per_unit: number; unit: string; provisional: boolean };
  /** UTC month, `YYYY-MM`. */
  period: string;
  resets_at: string;
  /** Hard spending limit for the month. 0 = managed execution is off for this workspace. */
  limit_micro_usd: number;
  limit_source: 'default' | 'custom';
  max_limit_micro_usd: number;
  spent_micro_usd: number;
  /** Held by runs in progress. */
  held_micro_usd: number;
  /** Promotional credits that can still be used. */
  credits_micro_usd: number;
  /** What a new run could still reserve. */
  available_micro_usd: number;
  max_run_seconds: number;
  credits: UsageCreditDto[];
}

/** `GET /api/orgs/:org/managed-usage/runs/:run` */
export interface RunCostResponse {
  run_id: string;
  product: string;
  meter: string;
  status: 'reserved' | 'settled' | 'released';
  period: string;
  rate_micro_usd: number;
  reserved_units: number;
  reserved_micro_usd: number;
  billed_units: number;
  /** Measured execution, in whole units. Differs from billed_units when a run is waived or capped. */
  measured_units: number;
  execution_ms: number | null;
  /** Time spent queued. Never billed. */
  queue_ms: number | null;
  amount_micro_usd: number;
  credit_micro_usd: number;
  billable_micro_usd: number;
  corrections_micro_usd: number;
  net_billable_micro_usd: number;
  waived: 'never_started' | 'platform_failure' | null;
  /** Why the run cost what it cost, in a sentence. */
  explanation: string;
  reserved_at: string;
  settled_at: string | null;
  corrections: { id: string; micro_usd: number; reason: string; at: string }[];
}

export interface UsageStatementLineDto {
  product: string;
  meter: string | null;
  kind: 'usage' | 'credits' | 'adjustment';
  description: string;
  units: number;
  rate_micro_usd: number;
  /** Signed: credits and refunds are negative. */
  amount_micro_usd: number;
  entries: number;
}

/** `GET /api/orgs/:org/managed-usage/statements/:period` */
export interface UsageStatementResponse {
  period: string;
  status: 'open' | 'closed';
  currency: 'USD';
  lines: UsageStatementLineDto[];
  usage_micro_usd: number;
  credits_micro_usd: number;
  adjustments_micro_usd: number;
  total_micro_usd: number;
  /** The total in whole cents (half up). Nothing is charged: live billing is not enabled. */
  payable_cents: number;
  rounding_micro_usd: number;
  settlements: number;
  waived: number;
  /** Periods with a statement, newest first. */
  periods: string[];
}

// ---- managed execution: destinations and runs (gated: PARITY_MANAGED_EXECUTION) ---------------

export type DestinationStatus = 'pending' | 'verified' | 'expired' | 'revoked';
export type DestinationMethod = 'dns' | 'http';

export interface ManagedDestinationDto {
  id: string;
  /** `https://api.example.com` (default ports omitted). The whole scope of the verification. */
  origin: string;
  scheme: 'https' | 'http';
  host: string;
  port: number;
  status: DestinationStatus;
  /** The method the challenge is for; after verification, the method that proved control. */
  method: DestinationMethod;
  /** Methods that can verify this origin. DNS always can. */
  methods_allowed: DestinationMethod[];
  /** Why this host name is no longer accepted as a destination, when it is not. */
  http_refusal: string | null;
  /**
   * The name is under a shared-platform suffix (`*.vercel.app`, `*.herokuapp.com`, …): its verification
   * lasts hours, covers this exact origin only, and is renewed only by asking for the check again.
   */
  shared_platform: boolean;
  /** What to publish. Null once revoked: ask for a new challenge. */
  challenge: {
    expires_at: string;
    dns: { name: string; type: 'TXT'; value: string } | null;
    /** Serve `body` as text/plain at `url`. The URL does not contain the body. */
    http: { url: string; body: string; content_type: 'text/plain' } | null;
  } | null;
  verified_at: string | null;
  /** The verification authorises runs until this moment unless it is re-checked first. */
  verified_until: string | null;
  last_check: { at: string; outcome: 'verified' | 'mismatch' | 'unavailable'; detail: string } | null;
  /** A well-known HTTP check the executor has not answered yet. `last_check` and `status` change when it does. */
  pending_check: { probe_id: string; requested_at: string } | null;
  revoked_at: string | null;
  revoked_reason: string | null;
  created_at: string;
}

/** `GET /api/orgs/:org/managed/destinations` */
export interface ManagedDestinationsResponse {
  destinations: ManagedDestinationDto[];
  /** Days a verification lasts after its last successful check. */
  verification_days: number;
  /** Hours a verification of a shared-platform host name lasts. Never extended automatically. */
  shared_platform_verification_hours: number;
}

/**
 * What a check found. `pending`: the well-known HTTP check was handed to the
 * executor (HTTP 202); read the destination again for the answer.
 */
export type ManagedDestinationCheck =
  | { outcome: 'verified' }
  | { outcome: 'mismatch'; code: string; detail: string }
  | { outcome: 'unavailable'; detail: string; code?: string }
  | { outcome: 'pending'; probe_id: string };

/** `POST /api/orgs/:org/managed/destinations` and `…/:destination/check` */
export interface ManagedDestinationResponse {
  destination: ManagedDestinationDto;
}

export type ManagedRunStatus = 'queued' | 'dispatched' | 'completed' | 'cancelled' | 'limit_exceeded' | 'refused' | 'failed';

export type ManagedCredentialOutcome = 'accepted' | 'rejected' | 'not_established' | 'not_checked';

export interface ManagedRunDto {
  id: string;
  project_id: string;
  status: ManagedRunStatus;
  baseline: string;
  candidate: string;
  /** Names of the credentials supplied for the run. Values are never stored readable and never returned. */
  credential_names: string[];
  /**
   * How much of what the two environments returned the run's report carries:
   * `differences` (the default: what differed, with the differing values),
   * `outline` (where things differed, no returned value) or `full`.
   */
  share: 'full' | 'differences' | 'outline';
  max_duration_ms: number;
  cancel_requested_at: string | null;
  progress: { completed: number; total: number; at: string } | null;
  /** How the run ended, in the executor's words. */
  detail: string | null;
  /** The limit that stopped the run, when one did. */
  limit: string | null;
  refusal: string | null;
  /** `platform` = attributable to us and not billed. */
  failure_class: 'none' | 'customer' | 'platform' | null;
  failure_reason: string | null;
  /**
   * What the credential check made before the scenarios established, for each
   * environment, as the engine reported it. `accepted`: an operation that needs
   * credentials answered with them. `rejected`: the environment refused them; no
   * scenario was run. `not_established`: neither; only operations that answer
   * anyone were reached, so nothing shows that the credentials work.
   * `not_checked` (both environments): the check asked nothing, because no
   * scenario in the plan is a read it can use; every scenario was run with the
   * credentials unchecked, and `message` says what the plan would need. Null:
   * nothing was reported (the run never reached the check, or the engine in the
   * executor reports only rejections). Null, `not_established` and
   * `not_checked` are NOT a successful check.
   */
  credential_check: { baseline: ManagedCredentialOutcome; candidate: ManagedCredentialOutcome; message: string } | null;
  /** Execution time reported by the executor, and what was metered from it. Queue time is separate and never billed. */
  usage: { runner_ms: number; metered_ms: number; executor_queued_ms: number; requests: number; response_bytes: number } | null;
  /** The stored report (the ordinary run view), when there is one. */
  run_id: string | null;
  report_status: 'stored' | 'none' | 'rejected' | null;
  report_detail: string | null;
  created_at: string;
  handed_out_at: string | null;
  finished_at: string | null;
}

/** `GET /api/orgs/:org/managed/runs` */
export interface ManagedRunsResponse {
  runs: ManagedRunDto[];
}

/** `POST /api/orgs/:org/managed/runs`, `GET …/:run`, `POST …/:run/cancel` */
export interface ManagedRunResponse {
  run: ManagedRunDto;
  /** What the run reserved and, once it ended, what it cost and why. */
  cost: RunCostResponse | null;
}
