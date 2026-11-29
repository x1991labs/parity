/**
 * Runtime configuration. Every credential and every provider choice comes
 * from environment variables and nowhere else, so any external service can be
 * swapped or moved to another account without a code change.
 *
 * Everything is read lazily so tests (and scripts) can set variables before
 * first use. Nothing here touches the filesystem: it must load on Workers.
 */

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

const str = (name: string): string | null => {
  const raw = process.env[name]?.trim();
  return raw ? raw : null;
};

/** Comma-separated values, trimmed, empty entries dropped. */
function list(name: string): string[] {
  return (process.env[name] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function choice<T extends string>(name: string, allowed: readonly T[]): T | null {
  const raw = str(name)?.toLowerCase();
  if (!raw) return null;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  }
  return raw as T;
}

import { liveBillingAllowed, resolveGates, uploadsEnabled, type Gate } from './gates.ts';

export const PRODUCT = 'parity';

/** `unlimited` / `none` → null; a non-negative integer → that number; anything else → the fallback. */
function quota(name: string, fallback: number | null): number | null {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) return fallback;
  if (raw === 'unlimited' || raw === 'none') return null;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : fallback;
}

/** Hard ceiling of the ingest body limit, whatever the environment says. */
export const INGEST_BODY_BYTES_CEILING = 20 * 1024 * 1024;
/** Default ingest body limit: sized for the Workers isolate (128 MB, 30 s CPU); see apps/web/CLOUDFLARE.md. */
export const INGEST_BODY_BYTES_DEFAULT = 8 * 1024 * 1024;

export const config = {
  get isProduction(): boolean {
    return process.env.NODE_ENV === 'production';
  },
  /** True inside the Cloudflare Workers runtime (workerd). */
  get isWorkers(): boolean {
    return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
  },

  /**
   * Local Workers preview (`npm run cf:preview`): a production BUILD running in
   * local workerd with development identities, local billing and plain-TCP
   * Postgres. Only ever set in `.dev.vars`; the custom Worker entry refuses to
   * serve any non-loopback hostname while it is on, so a deployment that sets
   * it by mistake answers 503 instead of exposing development sign-in.
   */
  get localPreview(): boolean {
    return process.env.PARITY_LOCAL_PREVIEW === '1';
  },
  /** Production rules apply (a production build that is not the local preview). */
  get isStrictProduction(): boolean {
    return this.isProduction && !this.localPreview;
  },

  /**
   * The four release gates (public registration, uploads, managed execution,
   * live billing). Independent of each other; see gates.ts.
   */
  get gates(): Record<Gate, boolean> {
    return resolveGates(process.env);
  },

  // ---- database ----
  /** Postgres connection string (Supabase). Absent = in-process PGlite (never in production). */
  get databaseUrl(): string | null {
    return str('DATABASE_URL');
  },
  /** PGlite data directory, or `memory://` (the default under test). */
  get pgliteDir(): string {
    const raw = str('PARITY_PGLITE_DIR');
    if (raw === 'memory://' || (!raw && process.env.NODE_ENV === 'test')) return 'memory://';
    return raw ?? 'data/pglite';
  },
  /** Module the embedded database is loaded from at runtime (never bundled). */
  get pgliteModule(): string {
    return str('PARITY_PGLITE_MODULE') ?? ['@electric-sql', 'pglite'].join('/');
  },
  get dbPoolMax(): number {
    return Math.max(1, int('PARITY_DB_POOL_MAX', 5));
  },
  /** `verify` (default with DATABASE_CA_CERT), `require` (encrypt, no verification) or `disable`. */
  get dbSsl(): 'verify' | 'require' | 'disable' {
    return choice('PARITY_DB_SSL', ['verify', 'require', 'disable'] as const) ?? (str('DATABASE_CA_CERT') ? 'verify' : 'require');
  },
  get dbCaCert(): string | null {
    return str('DATABASE_CA_CERT');
  },

  // ---- identity ----
  /**
   * `clerk` whenever CLERK_SECRET_KEY is set (or asked for); `local` signed dev
   * identities otherwise. `local` is refused in production, always.
   */
  get authMode(): 'clerk' | 'local' {
    const raw = choice('PARITY_AUTH', ['clerk', 'local'] as const);
    const mode = raw ?? (str('CLERK_SECRET_KEY') ? 'clerk' : 'local');
    if (mode === 'local' && this.isStrictProduction) {
      throw new Error('Local development identities are refused in production: configure Clerk (CLERK_SECRET_KEY)');
    }
    if (mode === 'clerk' && this.isProduction && !str('CLERK_SECRET_KEY')) {
      throw new Error('PARITY_AUTH=clerk requires CLERK_SECRET_KEY');
    }
    return mode;
  },
  get clerkWebhookSecret(): string | null {
    return str('CLERK_WEBHOOK_SIGNING_SECRET');
  },
  get devSessionSecret(): string | null {
    return str('PARITY_DEV_SESSION_SECRET');
  },

  // ---- application ----
  /** Public origin of the app, e.g. https://parity.example.com (no trailing slash). */
  get appUrl(): string | null {
    const raw = str('PARITY_APP_URL');
    if (!raw) return null;
    try {
      return new URL(raw).origin;
    } catch {
      return null;
    }
  },
  get trustedProxyHops(): number {
    return int('PARITY_TRUSTED_PROXY_HOPS', 1);
  },
  get cronSecret(): string | null {
    return str('CRON_SECRET');
  },
  get orgPurgeGraceDays(): number {
    return int('PARITY_ORG_PURGE_GRACE_DAYS', 7);
  },

  // ---- artifacts ----
  /** The explicit BLOB_STORE choice, or null to let the blob adapter decide from what is configured. */
  get blobStoreChoice(): 'r2' | 'postgres' | null {
    return choice('BLOB_STORE', ['r2', 'postgres'] as const);
  },
  /** @deprecated use the blob adapter; kept for callers that only know about S3 credentials. */
  get blobStore(): 'r2' | 'postgres' {
    return this.blobStoreChoice ?? (str('R2_BUCKET') && str('R2_ACCESS_KEY_ID') ? 'r2' : 'postgres');
  },
  r2: {
    get accountId(): string | null {
      return str('R2_ACCOUNT_ID');
    },
    get accessKeyId(): string | null {
      return str('R2_ACCESS_KEY_ID');
    },
    get secretAccessKey(): string | null {
      return str('R2_SECRET_ACCESS_KEY');
    },
    get bucket(): string | null {
      return str('R2_BUCKET');
    },
    /** Any S3-compatible endpoint; defaults to https://<account>.r2.cloudflarestorage.com */
    get endpoint(): string | null {
      return str('R2_ENDPOINT');
    },
    get region(): string {
      return str('R2_REGION') ?? 'auto';
    },
  },

  limits: {
    /** Default 8 MiB; configurable up to 20 MiB (the ceiling the pipeline is tested for). */
    get ingestBodyBytes(): number {
      return Math.min(int('PARITY_INGEST_MAX_BODY_BYTES', INGEST_BODY_BYTES_DEFAULT), INGEST_BODY_BYTES_CEILING);
    },
    get ingestScenarios(): number {
      return int('PARITY_INGEST_MAX_SCENARIOS', 10_000);
    },
    /** At most 8 MiB: a chunk (target + one scenario) must decompress within the 32 MiB read bound. */
    get scenarioBytes(): number {
      return Math.min(int('PARITY_INGEST_MAX_SCENARIO_BYTES', 1024 * 1024), 8 * 1024 * 1024);
    },
    /** 1 KiB – 8 MiB. */
    get chunkBytes(): number {
      return Math.min(Math.max(1024, int('PARITY_ARTIFACT_CHUNK_BYTES', 512 * 1024)), 8 * 1024 * 1024);
    },
    get ingestPerMinute(): number {
      return int('PARITY_INGEST_RATE_PER_MIN', 60);
    },
    get jsonBodyBytes(): number {
      return int('PARITY_JSON_MAX_BODY_BYTES', 256 * 1024);
    },
    /** Analytics events one request may emit; the rest are dropped (best effort by design). */
    get analyticsEventsPerRequest(): number {
      return int('PARITY_ANALYTICS_MAX_EVENTS_PER_REQUEST', 5);
    },
  },

  // ---- spending safeguards (whole deployment) ----
  safeguards: {
    /**
     * The uploads gate is shut: every ingest answers 503. PARITY_INGEST_DISABLED=1
     * (the kill switch), or a production deployment without PARITY_UPLOADS=1.
     */
    get ingestDisabled(): boolean {
      return !uploadsEnabled(process.env);
    },
    /** Runs accepted per UTC day across ALL organisations (null = no cap). */
    get globalIngestPerDay(): number | null {
      return quota('PARITY_GLOBAL_INGEST_PER_DAY', 5_000);
    },
    /** Emails handed to the provider per UTC day across ALL organisations (null = no cap). */
    get globalEmailsPerDay(): number | null {
      return quota('PARITY_GLOBAL_EMAILS_PER_DAY', 90);
    },
  },
  /** Per-plan quota override: PARITY_QUOTA_<PLAN>_<NAME>, e.g. PARITY_QUOTA_FREE_RUNS_PER_DAY=100 or =unlimited. */
  quotaOverride(plan: string, name: string, fallback: number | null): number | null {
    return quota(`PARITY_QUOTA_${plan.toUpperCase()}_${name.toUpperCase()}`, fallback);
  },

  /** Per-plan managed execution override: PARITY_MANAGED_<PLAN>_<NAME> (a non-negative integer). */
  managedOverride(plan: string, name: string, fallback: number): number {
    return int(`PARITY_MANAGED_${plan.toUpperCase()}_${name.toUpperCase()}`, fallback);
  },

  // ---- managed execution: the control plane (server/managed/) ----
  /**
   * Everything here is inert while the managed execution gate is shut. Keys are
   * 32 bytes in standard base64, in the form `parity-executor keygen` writes.
   */
  managed: {
    /** The one executor jobs are addressed to (its PARITY_EXECUTOR_ID). */
    get executorId(): string | null {
      return str('PARITY_MANAGED_EXECUTOR_ID');
    },
    /** Public halves of the executor's Ed25519 signing key (`signing.pub`); several allow rotation. */
    get executorSigningPublicKeys(): string[] {
      return list('PARITY_MANAGED_EXECUTOR_SIGNING_PUBLIC_KEYS');
    },
    /** Public half of the executor's X25519 sealing key (`sealing.pub`). */
    get executorSealingPublicKey(): string | null {
      return str('PARITY_MANAGED_EXECUTOR_SEALING_PUBLIC_KEY');
    },
    /** SECRET. The dispatch key (`dispatch.key`): signs jobs and cancellations. */
    get dispatchSigningKey(): string | null {
      return str('PARITY_MANAGED_DISPATCH_SIGNING_KEY');
    },
    /** The operator's switch in the environment: no job is handed out while it is 1. */
    get dispatchPaused(): boolean {
      return process.env.PARITY_MANAGED_DISPATCH_PAUSED === '1';
    },
    /** `doh` or `local`. Local answers from an in-memory zone and is refused in production. */
    get dnsProvider(): 'doh' | 'local' {
      const raw = choice('PARITY_MANAGED_DNS', ['doh', 'local'] as const);
      const strict = process.env.NODE_ENV === 'production' && process.env.PARITY_LOCAL_PREVIEW !== '1';
      if (raw === 'local' && strict) throw new Error('PARITY_MANAGED_DNS=local is not allowed in production');
      return raw ?? (strict ? 'doh' : 'local');
    },
    get dohUrl(): string {
      return str('PARITY_MANAGED_DOH_URL') ?? 'https://cloudflare-dns.com/dns-query';
    },
    /** Host-name suffixes refused as destinations besides the built-in list and this application's own host. */
    get denyHostSuffixes(): string[] {
      return list('PARITY_MANAGED_DENY_HOST_SUFFIXES');
    },
    /** Suffixes treated as shared platforms (the short authorisation) besides the Public Suffix List's private section. */
    get sharedPlatformSuffixes(): string[] {
      return list('PARITY_MANAGED_SHARED_PLATFORM_SUFFIXES');
    },
    /** Address blocks refused at verification besides the built-in list (the executor's own addresses, a platform's ranges). */
    get denyCidrs(): string[] {
      return list('PARITY_MANAGED_DENY_CIDRS');
    },
    /** A verification lasts this long after its last successful check. */
    get verificationDays(): number {
      return Math.max(1, int('PARITY_MANAGED_VERIFICATION_DAYS', 30));
    },
    /** The periodic job re-checks a verification this long after its last successful check. */
    /**
     * Hours a verification of a SHARED-PLATFORM host name (`*.vercel.app`, `*.herokuapp.com`, …) authorises
     * runs after its last successful check. Proposed: 8; awaiting the owner's confirmation. Never extended
     * automatically: a person checks again. Between 1 hour and 7 days.
     */
    get sharedVerificationHours(): number {
      return Math.min(168, Math.max(1, int('PARITY_MANAGED_SHARED_VERIFICATION_HOURS', 8)));
    },
    /** Seconds a verification probe waits for an executor that can carry it out before it is given up. */
    get probeQueueTtlSeconds(): number {
      return Math.max(5, int('PARITY_MANAGED_PROBE_QUEUE_TTL_S', 120));
    },
    /** Seconds a signed probe is valid for, and (plus a margin) how long its answer is waited for. */
    get probeTtlSeconds(): number {
      return Math.min(300, Math.max(5, int('PARITY_MANAGED_PROBE_TTL_S', 60)));
    },
    get maxProbesPerPoll(): number {
      return Math.max(1, int('PARITY_MANAGED_MAX_PROBES_PER_POLL', 4));
    },
    get recheckDays(): number {
      return Math.max(1, int('PARITY_MANAGED_RECHECK_DAYS', 7));
    },
    /** A challenge that was never met stops being accepted after this long. */
    get challengeDays(): number {
      return Math.max(1, int('PARITY_MANAGED_CHALLENGE_DAYS', 7));
    },
    /** Destinations (in any state) one workspace may hold. */
    get maxDestinations(): number {
      return int('PARITY_MANAGED_MAX_DESTINATIONS', 50);
    },
    /** Verification attempts per hour: per destination, per workspace, and per host name across ALL workspaces. */
    get checksPerDestinationPerHour(): number {
      return int('PARITY_MANAGED_CHECKS_PER_DESTINATION_PER_HOUR', 6);
    },
    get checksPerOrgPerHour(): number {
      return int('PARITY_MANAGED_CHECKS_PER_ORG_PER_HOUR', 60);
    },
    get checksPerHostPerHour(): number {
      return int('PARITY_MANAGED_CHECKS_PER_HOST_PER_HOUR', 30);
    },
    /** Runs one workspace may have queued or running at once. */
    get concurrentRuns(): number {
      return int('PARITY_MANAGED_CONCURRENT_RUNS', 3);
    },
    /** Abuse ceilings per UTC day: per workspace, and for the whole deployment (null = no cap). */
    get runsPerDay(): number | null {
      return quota('PARITY_MANAGED_RUNS_PER_DAY', 200);
    },
    get globalRunsPerDay(): number | null {
      return quota('PARITY_MANAGED_GLOBAL_RUNS_PER_DAY', 2_000);
    },
    /** A run nobody collected within this time fails as ours and is not billed. */
    get queueTtlSeconds(): number {
      return Math.max(1, int('PARITY_MANAGED_QUEUE_TTL_S', 300));
    },
    /** How long a signed job stays valid after it is handed out (the executor allows at most 900). */
    get jobTtlSeconds(): number {
      return Math.min(900, Math.max(5, int('PARITY_MANAGED_JOB_TTL_S', 60)));
    },
    /** A lease ends this long after the job's validity plus its maximum duration. */
    get leaseMarginSeconds(): number {
      return Math.max(0, int('PARITY_MANAGED_LEASE_MARGIN_S', 300));
    },
    /** Longest a poll is held open, whatever the executor asks for. */
    get pollMaxHoldSeconds(): number {
      return Math.min(55, int('PARITY_MANAGED_POLL_MAX_HOLD_S', 25));
    },
    /** How often a held poll looks for work. */
    get pollIntervalMs(): number {
      return Math.max(50, int('PARITY_MANAGED_POLL_INTERVAL_MS', 1_000));
    },
    /** Jobs handed out in one poll response, whatever the executor says it has room for. */
    get maxJobsPerPoll(): number {
      return Math.max(1, int('PARITY_MANAGED_MAX_JOBS_PER_POLL', 4));
    },
    /** Per-run limit override: PARITY_MANAGED_LIMIT_<NAME> (a positive integer). */
    limit(name: string, fallback: number): number {
      const value = int(`PARITY_MANAGED_LIMIT_${name.toUpperCase()}`, fallback);
      return value > 0 ? value : fallback;
    },
  },

  // ---- billing ----
  /**
   * `stripe`, `local` (instant plan changes, no network; never in production)
   * or `none`. Default: stripe when STRIPE_SECRET_KEY is set, otherwise local
   * outside production and none in production.
   */
  get billingProvider(): 'stripe' | 'local' | 'none' {
    const raw = choice('BILLING_PROVIDER', ['stripe', 'local', 'none'] as const);
    const provider = raw ?? (str('STRIPE_SECRET_KEY') ? 'stripe' : this.isStrictProduction ? 'none' : 'local');
    if (provider === 'local' && this.isStrictProduction) return 'none';
    return provider;
  },
  stripe: {
    get secretKey(): string | null {
      return str('STRIPE_SECRET_KEY');
    },
    get webhookSecret(): string | null {
      return str('STRIPE_WEBHOOK_SECRET');
    },
    get pricePro(): string | null {
      return str('STRIPE_PRICE_PARITY_PRO');
    },
    get priceTeam(): string | null {
      return str('STRIPE_PRICE_PARITY_TEAM');
    },
    get apiVersion(): string {
      return str('STRIPE_API_VERSION') ?? '2026-11-18.endive';
    },
    get apiBase(): string {
      return str('STRIPE_API_BASE') ?? 'https://api.stripe.com';
    },
    /** The live-billing gate (PARITY_ALLOW_LIVE_BILLING=1). */
    get allowLive(): boolean {
      return liveBillingAllowed(process.env);
    },
  },

  // ---- analytics ----
  analytics: {
    get provider(): 'posthog' | 'console' | 'none' {
      const raw = choice('ANALYTICS_PROVIDER', ['posthog', 'console', 'none'] as const);
      return raw ?? (str('POSTHOG_KEY') ? 'posthog' : 'none');
    },
    get posthogKey(): string | null {
      return str('POSTHOG_KEY');
    },
    get posthogHost(): string {
      return (str('POSTHOG_HOST') ?? 'https://us.i.posthog.com').replace(/\/+$/, '');
    },
  },

  // ---- email ----
  get resendWebhookSecret(): string | null {
    return str('RESEND_WEBHOOK_SECRET');
  },
};
