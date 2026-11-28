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

function choice<T extends string>(name: string, allowed: readonly T[]): T | null {
  const raw = str(name)?.toLowerCase();
  if (!raw) return null;
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new Error(`${name} must be one of: ${allowed.join(', ')}`);
  }
  return raw as T;
}

export const PRODUCT = 'parity';

export const config = {
  get isProduction(): boolean {
    return process.env.NODE_ENV === 'production';
  },
  /** True inside the Cloudflare Workers runtime (workerd). */
  get isWorkers(): boolean {
    return typeof navigator !== 'undefined' && navigator.userAgent === 'Cloudflare-Workers';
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
    if (mode === 'local' && this.isProduction) {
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
  get blobStore(): 'r2' | 'postgres' {
    const raw = choice('BLOB_STORE', ['r2', 'postgres'] as const);
    return raw ?? (str('R2_BUCKET') && str('R2_ACCESS_KEY_ID') ? 'r2' : 'postgres');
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
    get ingestBodyBytes(): number {
      return int('PARITY_INGEST_MAX_BODY_BYTES', 20 * 1024 * 1024);
    },
    get ingestScenarios(): number {
      return int('PARITY_INGEST_MAX_SCENARIOS', 10_000);
    },
    get scenarioBytes(): number {
      return int('PARITY_INGEST_MAX_SCENARIO_BYTES', 1024 * 1024);
    },
    get chunkBytes(): number {
      return Math.max(1024, int('PARITY_ARTIFACT_CHUNK_BYTES', 512 * 1024));
    },
    get ingestPerMinute(): number {
      return int('PARITY_INGEST_RATE_PER_MIN', 60);
    },
    get jsonBodyBytes(): number {
      return int('PARITY_JSON_MAX_BODY_BYTES', 256 * 1024);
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
    const provider = raw ?? (str('STRIPE_SECRET_KEY') ? 'stripe' : this.isProduction ? 'none' : 'local');
    if (provider === 'local' && this.isProduction) return 'none';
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
    get allowLive(): boolean {
      return process.env.PARITY_ALLOW_LIVE_BILLING === '1';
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
