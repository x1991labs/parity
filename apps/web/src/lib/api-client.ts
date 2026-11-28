/**
 * Typed fetch client for the hosted API. Safe for client components (no
 * server imports). Every call throws `ApiError` on a non-2xx response.
 *
 * Cookies are sent automatically (same origin); the browser adds the `Origin`
 * header that the server's CSRF check requires on non-GET requests.
 */
import type {
  ApiErrorBody,
  AuditResponse,
  BillingResponse,
  BulkReviewRequest,
  CheckoutRequest,
  CreateProjectRequest,
  CreateTokenRequest,
  CreateTokenResponse,
  DevIdentitiesResponse,
  DevPlanRequest,
  DevSessionRequest,
  MeResponse,
  MemberDto,
  MembersResponse,
  NotificationSubscriptionResponse,
  OrgDto,
  PlanId,
  PortalRequest,
  ProjectDto,
  ProjectListItem,
  ProjectsResponse,
  PutReviewRequest,
  PutReviewsResponse,
  RedirectResponse,
  Role,
  RunDetailResponse,
  RunReviewsResponse,
  RunsResponse,
  ScenarioDetailResponse,
  TokenDto,
  TokensResponse,
  UpdateOrgRequest,
  UpdateProjectRequest,
  UsageResponse,
  Verdict,
} from './api-types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** The full `error` object from the response (e.g. `required_plan`, `issues`, `retry_after`). */
  readonly details: ApiErrorBody['error'];

  constructor(status: number, code: string, message: string, details?: ApiErrorBody['error']) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.details = details ?? { code, message };
  }

  /** The plan that would unlock the action, for `plan_required` errors. */
  get requiredPlan(): PlanId | null {
    return this.code === 'plan_required' ? (this.details.required_plan ?? null) : null;
  }
  get isUnauthorized(): boolean {
    return this.status === 401;
  }
  get isNotFound(): boolean {
    return this.status === 404;
  }
  /** A usage quota or deployment-wide cap refused the request; `details` has `quota`, `limit`, `used`, `resets_at`. */
  get isQuotaExceeded(): boolean {
    return this.code === 'quota_exceeded';
  }
  /** Signed in, but no active organisation: prompt to create or select one. */
  get isOrganizationRequired(): boolean {
    return this.code === 'organization_required';
  }
}

export const isApiError = (err: unknown): err is ApiError => err instanceof ApiError;

export interface RequestOptions {
  signal?: AbortSignal;
  /** Override for server-side use or tests. Defaults to global fetch. */
  fetch?: typeof fetch;
  /** Prefix for server-side use, e.g. `https://parity.example.com`. Defaults to same origin. */
  baseUrl?: string;
  headers?: Record<string, string>;
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
type Query = Record<string, string | number | null | undefined>;

const seg = (value: string): string => encodeURIComponent(value);

function withQuery(path: string, query?: Query): string {
  if (!query) return path;
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(query)) {
    if (value !== null && value !== undefined && value !== '') params.set(key, String(value));
  }
  const qs = params.toString();
  return qs ? `${path}?${qs}` : path;
}

export async function apiRequest<T>(method: Method, path: string, body?: unknown, options: RequestOptions = {}): Promise<T> {
  const doFetch = options.fetch ?? fetch;
  let res: Response;
  try {
    res = await doFetch(`${options.baseUrl ?? ''}${path}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal: options.signal,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...options.headers,
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    throw new ApiError(0, 'network_error', 'Could not reach the server');
  }
  let data: unknown = null;
  try {
    data = await res.json();
  } catch {
    /* not JSON */
  }
  if (!res.ok) {
    const error = (data as Partial<ApiErrorBody> | null)?.error;
    if (error && typeof error.code === 'string' && typeof error.message === 'string') {
      throw new ApiError(res.status, error.code, error.message, error);
    }
    throw new ApiError(res.status, 'http_error', `Request failed (${res.status})`);
  }
  return data as T;
}

const get = <T>(path: string, o?: RequestOptions) => apiRequest<T>('GET', path, undefined, o);

/** SWR-compatible fetcher: `useSWR<MeResponse>('/api/auth/me', fetcher)`. */
export const fetcher = <T>(path: string): Promise<T> => get<T>(path);

export interface RunListParams {
  cursor?: string | null;
  limit?: number;
  verdict?: Verdict | null;
  pr?: number | null;
}
export interface PageParams {
  cursor?: string | null;
  limit?: number;
}

/**
 * Paths, exported so SWR keys and the client cannot drift apart. `org` is the
 * ACTIVE organisation's id or slug; `project` is a project id or slug.
 */
const orgBase = (org: string) => `/api/orgs/${seg(org)}`;
const projectBase = (org: string, project: string) => `${orgBase(org)}/projects/${seg(project)}`;
const runBase = (org: string, run: string) => `${orgBase(org)}/runs/${seg(run)}`;

export const paths = {
  me: () => '/api/auth/me',
  devSession: () => '/api/dev/session',
  devIdentities: () => '/api/dev/identities',
  org: orgBase,
  members: (org: string) => `${orgBase(org)}/members`,
  memberRole: (org: string, userId: string) => `${orgBase(org)}/members/${seg(userId)}/role`,
  orgAudit: (org: string, q?: PageParams) => withQuery(`${orgBase(org)}/audit`, { ...q }),
  billing: (org: string) => `${orgBase(org)}/billing`,
  usage: (org: string) => `${orgBase(org)}/usage`,
  projects: (org: string) => `${orgBase(org)}/projects`,
  project: projectBase,
  tokens: (org: string, project: string) => `${projectBase(org, project)}/tokens`,
  token: (org: string, project: string, token: string) => `${projectBase(org, project)}/tokens/${seg(token)}`,
  runs: (org: string, project: string, q?: RunListParams) => withQuery(`${projectBase(org, project)}/runs`, { ...q }),
  projectAudit: (org: string, project: string, q?: PageParams) => withQuery(`${projectBase(org, project)}/audit`, { ...q }),
  notifications: (org: string, project: string) => `${projectBase(org, project)}/notifications`,
  run: runBase,
  /** The run with only its first scenario rows: small and fast, for the first paint of a large run. */
  runFirst: (org: string, run: string) => `${runBase(org, run)}?limit=200`,
  scenario: (org: string, run: string, scenario: string) => `${runBase(org, run)}/scenarios/${seg(scenario)}`,
  reviews: (org: string, run: string) => `${runBase(org, run)}/reviews`,
  reviewsBulk: (org: string, run: string) => `${runBase(org, run)}/reviews/bulk`,
} as const;

type O = RequestOptions;

export const api = {
  // ---- session ----
  /** Never throws for "signed out": `user` is null then. */
  me: (o?: O) => get<MeResponse>(paths.me(), o),
  /** Local auth mode only (404 in Clerk mode): become a fake user. */
  devSignIn: (body: DevSessionRequest, o?: O) => apiRequest<MeResponse>('POST', paths.devSession(), body, o),
  devSignOut: (o?: O) => apiRequest<{ ok: true }>('DELETE', paths.devSession(), undefined, o),
  devIdentities: (o?: O) => get<DevIdentitiesResponse>(paths.devIdentities(), o),

  // ---- organisation (members and invitations are managed in Clerk) ----
  getOrg: (org: string, o?: O) => get<{ org: OrgDto }>(paths.org(org), o),
  updateOrg: (org: string, body: UpdateOrgRequest, o?: O) => apiRequest<{ org: OrgDto }>('PATCH', paths.org(org), body, o),
  listMembers: (org: string, o?: O) => get<MembersResponse>(paths.members(org), o),
  /** Override a person's Parity role (admin, Team plan). */
  setMemberRole: (org: string, userId: string, role: Role, o?: O) =>
    apiRequest<{ member: MemberDto }>('PUT', paths.memberRole(org, userId), { role }, o),
  /** Back to the role that follows from Clerk. */
  resetMemberRole: (org: string, userId: string, o?: O) =>
    apiRequest<{ member: MemberDto }>('DELETE', paths.memberRole(org, userId), undefined, o),
  orgAudit: (org: string, q?: PageParams, o?: O) => get<AuditResponse>(paths.orgAudit(org, q), o),

  // ---- projects ----
  listProjects: (org: string, o?: O) => get<ProjectsResponse>(paths.projects(org), o),
  getProject: (org: string, project: string, o?: O) => get<{ project: ProjectListItem }>(paths.project(org, project), o),
  createProject: (org: string, body: CreateProjectRequest, o?: O) =>
    apiRequest<{ project: ProjectDto }>('POST', paths.projects(org), body, o),
  updateProject: (org: string, project: string, body: UpdateProjectRequest, o?: O) =>
    apiRequest<{ project: ProjectDto }>('PATCH', paths.project(org, project), body, o),
  deleteProject: (org: string, project: string, o?: O) => apiRequest<{ ok: true }>('DELETE', paths.project(org, project), undefined, o),
  projectAudit: (org: string, project: string, q?: PageParams, o?: O) => get<AuditResponse>(paths.projectAudit(org, project, q), o),

  // ---- tokens ----
  listTokens: (org: string, project: string, o?: O) => get<TokensResponse>(paths.tokens(org, project), o),
  /** `secret` in the response is shown once and cannot be retrieved again. */
  createToken: (org: string, project: string, body: CreateTokenRequest, o?: O) =>
    apiRequest<CreateTokenResponse>('POST', paths.tokens(org, project), body, o),
  revokeToken: (org: string, project: string, token: string, o?: O) =>
    apiRequest<{ token: TokenDto }>('DELETE', paths.token(org, project, token), undefined, o),

  // ---- notifications (the current user's own subscription) ----
  getNotifications: (org: string, project: string, o?: O) => get<NotificationSubscriptionResponse>(paths.notifications(org, project), o),
  subscribeRunFailed: (org: string, project: string, o?: O) =>
    apiRequest<NotificationSubscriptionResponse>('PUT', paths.notifications(org, project), undefined, o),
  unsubscribeRunFailed: (org: string, project: string, o?: O) =>
    apiRequest<NotificationSubscriptionResponse>('DELETE', paths.notifications(org, project), undefined, o),

  // ---- runs & scenarios ----
  listRuns: (org: string, project: string, q?: RunListParams, o?: O) => get<RunsResponse>(paths.runs(org, project, q), o),
  getRun: (org: string, run: string, o?: O) => get<RunDetailResponse>(paths.run(org, run), o),
  deleteRun: (org: string, run: string, o?: O) => apiRequest<{ ok: true }>('DELETE', paths.run(org, run), undefined, o),
  /** `scenario` is the hosted row id (`scn_…`) from the run detail. */
  getScenario: (org: string, run: string, scenario: string, o?: O) => get<ScenarioDetailResponse>(paths.scenario(org, run, scenario), o),

  // ---- review ----
  listReviews: (org: string, run: string, o?: O) => get<RunReviewsResponse>(paths.reviews(org, run), o),
  putReview: (org: string, run: string, body: PutReviewRequest, o?: O) =>
    apiRequest<PutReviewsResponse>('PUT', paths.reviews(org, run), body, o),
  putReviews: (org: string, run: string, body: BulkReviewRequest, o?: O) =>
    apiRequest<PutReviewsResponse>('PUT', paths.reviewsBulk(org, run), body, o),

  // ---- usage (any member; current usage against the plan's quotas) ----
  getUsage: (org: string, o?: O) => get<UsageResponse>(paths.usage(org), o),

  // ---- billing ----
  getBilling: (org: string, o?: O) => get<BillingResponse>(paths.billing(org), o),
  /** Returns a URL to redirect to (Stripe Checkout; with the local provider, straight back with `?checkout=success`). */
  startCheckout: (org: string, body: CheckoutRequest, o?: O) =>
    apiRequest<RedirectResponse>('POST', `${paths.billing(org)}/checkout`, body, o),
  openBillingPortal: (org: string, body: PortalRequest = {}, o?: O) =>
    apiRequest<RedirectResponse>('POST', `${paths.billing(org)}/portal`, body, o),
  /** Local billing provider only (404 otherwise). */
  setDevPlan: (org: string, body: DevPlanRequest, o?: O) =>
    apiRequest<BillingResponse>('POST', `${paths.billing(org)}/dev-plan`, body, o),
} as const;
