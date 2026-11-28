/**
 * Environment separation: staging and production must never share a resource.
 *
 * `ENVIRONMENTS` is the registry of what belongs to which environment (names
 * and identifiers only — nothing here is a secret). `checkEnvironment` compares
 * a configuration with the registry and reports every way in which it points
 * at the other environment, or cannot be shown not to.
 *
 * Used in three places:
 *   - scripts/check-env.ts, before a deploy or a migration (refuses on any problem);
 *   - GET /api/health/ready at runtime (a mis-pointed deployment is not ready);
 *   - tests/operations.test.ts.
 *
 * Pure and dependency-free: no filesystem, no network, no process.env unless
 * it is passed in. Messages name variables and registry values; they never
 * contain the value of a credential.
 */

export type EnvironmentName = 'development' | 'staging' | 'production';
export type DeployedEnvironment = 'staging' | 'production';
export const DEPLOYED_ENVIRONMENTS: readonly DeployedEnvironment[] = ['staging', 'production'];

export interface EnvironmentSpec {
  /** Public hostname of the app. */
  appHost: string;
  /** Cloudflare Worker name. */
  workerName: string;
  /** Which kind of Clerk instance: `development` keys are pk_test_/sk_test_, `production` keys are pk_live_/sk_live_. */
  clerkInstance: 'development' | 'production';
  /** Clerk frontend API host of the instance (encoded in the publishable key), once it exists. */
  clerkFrontendApi: string | null;
  /** Supabase project ref of the database, once it exists. */
  supabaseProjectRef: string | null;
  /** Hyperdrive configuration id, once it exists. */
  hyperdriveId: string | null;
  r2Bucket: string;
  queue: string;
  deadLetterQueue: string;
}

/**
 * NOTHING HERE IS PROVISIONED. The names are the ones wrangler.jsonc already
 * uses (production) and the ones proposed for staging; the `null`s are
 * identifiers a provider issues when the resource is created. Until they are
 * filled in, the check refuses to deploy to that environment — which is the
 * correct answer for an environment that does not exist.
 */
export const ENVIRONMENTS: Record<DeployedEnvironment, EnvironmentSpec> = {
  staging: {
    appHost: 'staging.parity.x1991labs.com',
    workerName: 'parity-web-staging',
    clerkInstance: 'development',
    clerkFrontendApi: null,
    supabaseProjectRef: null,
    hyperdriveId: null,
    r2Bucket: 'parity-artifacts-staging',
    queue: 'parity-jobs-staging',
    deadLetterQueue: 'parity-jobs-staging-dlq',
  },
  production: {
    appHost: 'parity.x1991labs.com',
    workerName: 'parity-web',
    clerkInstance: 'production',
    clerkFrontendApi: null,
    supabaseProjectRef: null,
    hyperdriveId: null,
    r2Bucket: 'parity-artifacts',
    queue: 'parity-jobs',
    deadLetterQueue: 'parity-jobs-dlq',
  },
};

export interface Problem {
  code:
    | 'environment_undeclared'
    | 'environment_unknown'
    | 'environment_mismatch'
    | 'points_at_other_environment'
    | 'not_this_environment'
    | 'registry_incomplete'
    | 'placeholder'
    | 'forbidden_setting'
    | 'shared_resource';
  /** The variable or configuration key concerned. */
  subject: string;
  message: string;
}

type Env = Record<string, string | undefined>;
type Registry = Record<DeployedEnvironment, EnvironmentSpec>;

const other = (name: DeployedEnvironment): DeployedEnvironment => (name === 'staging' ? 'production' : 'staging');
const set = (env: Env, name: string): string | null => {
  const raw = env[name]?.trim();
  return raw ? raw : null;
};
const isLoopback = (host: string): boolean => host === 'localhost' || host === '::1' || host === '[::1]' || /^127\./.test(host);
const PLACEHOLDER_ID = /^0+$/;

/** The declared environment, or null when it is missing or not a known name. */
export function declaredEnvironment(env: Env): EnvironmentName | null {
  const raw = set(env, 'PARITY_ENVIRONMENT')?.toLowerCase();
  return raw === 'development' || raw === 'staging' || raw === 'production' ? raw : null;
}

/**
 * What a database URL identifies, without its credentials: the Supabase
 * project ref when there is one (`postgres.<ref>` on the pooler, or
 * `db.<ref>.supabase.co`), otherwise the host.
 */
export function databaseIdentity(url: string): { projectRef: string | null; host: string; database: string } | null {
  try {
    const u = new URL(url);
    const user = decodeURIComponent(u.username);
    const pooled = /^postgres\.([a-z0-9]{8,40})$/.exec(user)?.[1] ?? null;
    const direct = /^db\.([a-z0-9]{8,40})\.supabase\.(co|com|net)$/.exec(u.hostname)?.[1] ?? null;
    return { projectRef: pooled ?? direct, host: u.hostname, database: u.pathname.replace(/^\//, '') };
  } catch {
    return null;
  }
}

/** Frontend API host inside a Clerk publishable key (`pk_test_` + base64("<host>$")). */
export function clerkFrontendApiOf(publishableKey: string): string | null {
  const encoded = /^pk_(?:test|live)_(.+)$/.exec(publishableKey)?.[1];
  if (!encoded) return null;
  try {
    const decoded = atob(encoded);
    return decoded.endsWith('$') && /^[a-z0-9.-]+\$$/i.test(decoded) ? decoded.slice(0, -1).toLowerCase() : null;
  } catch {
    return null;
  }
}

export interface CheckOptions {
  registry?: Registry;
  /**
   * The environment the caller intends (a deploy or migration target). When
   * given, the configuration must declare exactly this one.
   */
  expect?: EnvironmentName;
  /**
   * Deploy / migrate time: identifiers that are still `null` in the registry
   * are a refusal. At runtime (the readiness check) only what the process can
   * see is compared.
   */
  strict?: boolean;
}

/** Every way in which `env` points at the wrong environment. Empty = separated. */
export function checkEnvironment(env: Env, options: CheckOptions = {}): Problem[] {
  const registry = options.registry ?? ENVIRONMENTS;
  const problems: Problem[] = [];
  const add = (code: Problem['code'], subject: string, message: string) => problems.push({ code, subject, message });
  const strictProduction = env.NODE_ENV === 'production' && env.PARITY_LOCAL_PREVIEW !== '1';

  const raw = set(env, 'PARITY_ENVIRONMENT');
  const declared = declaredEnvironment(env);
  if (raw && !declared) add('environment_unknown', 'PARITY_ENVIRONMENT', 'PARITY_ENVIRONMENT must be development, staging or production.');
  if (!raw && (strictProduction || (options.expect && options.expect !== 'development'))) {
    add('environment_undeclared', 'PARITY_ENVIRONMENT', 'PARITY_ENVIRONMENT is not set. A deployed build must say whether it is staging or production.');
  }
  if (options.expect && declared && declared !== options.expect) {
    add('environment_mismatch', 'PARITY_ENVIRONMENT', `This configuration declares ${declared}; the target is ${options.expect}.`);
  }
  const name = declared ?? options.expect ?? null;
  if (name === null) return problems;

  if (name === 'development') {
    if (strictProduction) add('forbidden_setting', 'PARITY_ENVIRONMENT', 'A production build cannot declare the development environment (only the loopback preview may).');
    // A development machine must not hold a deployed environment's resources either.
    for (const deployed of DEPLOYED_ENVIRONMENTS) {
      const spec = registry[deployed];
      const db = set(env, 'DATABASE_URL') ? databaseIdentity(env.DATABASE_URL!) : null;
      if (db?.projectRef && spec.supabaseProjectRef && db.projectRef === spec.supabaseProjectRef) {
        add('points_at_other_environment', 'DATABASE_URL', `DATABASE_URL is the ${deployed} database, and this is a development configuration.`);
      }
      if (set(env, 'R2_BUCKET') === spec.r2Bucket) add('points_at_other_environment', 'R2_BUCKET', `R2_BUCKET is the ${deployed} bucket (${spec.r2Bucket}), and this is a development configuration.`);
    }
    return problems;
  }

  const mine = registry[name];
  const theirs = registry[other(name)];
  const otherName = other(name);

  if (env.PARITY_LOCAL_PREVIEW === '1') add('forbidden_setting', 'PARITY_LOCAL_PREVIEW', `PARITY_LOCAL_PREVIEW enables development sign-in and must not be set in ${name}.`);
  if (set(env, 'PARITY_AUTH')?.toLowerCase() === 'local') add('forbidden_setting', 'PARITY_AUTH', `Development identities (PARITY_AUTH=local) are not allowed in ${name}.`);
  if (set(env, 'PARITY_DB_SSL')?.toLowerCase() === 'disable') add('forbidden_setting', 'PARITY_DB_SSL', `PARITY_DB_SSL=disable is not allowed in ${name}.`);

  // ---- public origin ----
  const appUrl = set(env, 'PARITY_APP_URL');
  if (appUrl) {
    let host: string | null = null;
    try {
      host = new URL(appUrl).hostname.toLowerCase();
    } catch {
      host = null;
    }
    if (host === theirs.appHost) add('points_at_other_environment', 'PARITY_APP_URL', `PARITY_APP_URL is the ${otherName} origin (${theirs.appHost}).`);
    else if (host !== mine.appHost) add('not_this_environment', 'PARITY_APP_URL', `PARITY_APP_URL must be https://${mine.appHost} in ${name}.`);
  } else if (options.strict) {
    add('not_this_environment', 'PARITY_APP_URL', `PARITY_APP_URL is not set; it must be https://${mine.appHost} in ${name}.`);
  }

  // ---- Clerk instance ----
  const wantLive = mine.clerkInstance === 'production';
  for (const [variable, test, live] of [
    ['CLERK_SECRET_KEY', 'sk_test_', 'sk_live_'],
    ['NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', 'pk_test_', 'pk_live_'],
  ] as const) {
    const key = set(env, variable);
    if (!key) continue;
    const isLive = key.startsWith(live);
    const isTest = key.startsWith(test);
    if (!isLive && !isTest) add('not_this_environment', variable, `${variable} is not a Clerk key (expected ${wantLive ? live : test}…).`);
    else if (isLive !== wantLive) {
      add('points_at_other_environment', variable, `${variable} is a key of a Clerk ${isLive ? 'production' : 'development'} instance; ${name} uses a ${mine.clerkInstance} instance.`);
    }
  }
  const publishable = set(env, 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY');
  const frontendApi = publishable ? clerkFrontendApiOf(publishable) : null;
  if (frontendApi) {
    if (theirs.clerkFrontendApi && frontendApi === theirs.clerkFrontendApi) add('points_at_other_environment', 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', `The publishable key belongs to the ${otherName} Clerk instance.`);
    else if (mine.clerkFrontendApi && frontendApi !== mine.clerkFrontendApi) add('not_this_environment', 'NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY', `The publishable key does not belong to the ${name} Clerk instance (${mine.clerkFrontendApi}).`);
    else if (!mine.clerkFrontendApi && options.strict) add('registry_incomplete', 'clerkFrontendApi', `The ${name} Clerk instance is not recorded in the environment registry, so the key cannot be checked against it.`);
  }

  // ---- database ----
  const databaseUrl = set(env, 'DATABASE_URL');
  if (databaseUrl) {
    const db = databaseIdentity(databaseUrl);
    if (!db) add('not_this_environment', 'DATABASE_URL', 'DATABASE_URL is not a valid connection URL.');
    else if (isLoopback(db.host)) add('not_this_environment', 'DATABASE_URL', `DATABASE_URL is a local database; ${name} uses the ${name} Supabase project.`);
    else if (theirs.supabaseProjectRef && db.projectRef === theirs.supabaseProjectRef) add('points_at_other_environment', 'DATABASE_URL', `DATABASE_URL is the ${otherName} database.`);
    else if (!mine.supabaseProjectRef) add('registry_incomplete', 'supabaseProjectRef', `The ${name} Supabase project is not recorded in the environment registry, so DATABASE_URL cannot be shown to be the ${name} database.`);
    else if (db.projectRef !== mine.supabaseProjectRef) add('not_this_environment', 'DATABASE_URL', `DATABASE_URL is not the ${name} database (expected Supabase project ${mine.supabaseProjectRef}).`);
  }

  // ---- artifacts (S3 API; on Workers the bucket is a binding, checked in wrangler.jsonc) ----
  const bucket = set(env, 'R2_BUCKET');
  if (bucket) {
    if (bucket === theirs.r2Bucket) add('points_at_other_environment', 'R2_BUCKET', `R2_BUCKET is the ${otherName} bucket (${theirs.r2Bucket}).`);
    else if (bucket !== mine.r2Bucket) add('not_this_environment', 'R2_BUCKET', `R2_BUCKET must be ${mine.r2Bucket} in ${name}.`);
  }

  // ---- billing ----
  const stripeKey = set(env, 'STRIPE_SECRET_KEY');
  const stripeLive = stripeKey !== null && !stripeKey.startsWith('sk_test_') && !stripeKey.startsWith('rk_test_');
  if (name === 'staging') {
    if (stripeLive) add('points_at_other_environment', 'STRIPE_SECRET_KEY', 'STRIPE_SECRET_KEY is not a test-mode key. Staging never uses live billing.');
    if (env.PARITY_ALLOW_LIVE_BILLING === '1') add('forbidden_setting', 'PARITY_ALLOW_LIVE_BILLING', 'PARITY_ALLOW_LIVE_BILLING must never be set in staging.');
  } else if (stripeLive && env.PARITY_ALLOW_LIVE_BILLING !== '1') {
    add('forbidden_setting', 'STRIPE_SECRET_KEY', 'STRIPE_SECRET_KEY is a live key and live billing has not been authorised (PARITY_ALLOW_LIVE_BILLING).');
  }

  return problems;
}

// ---- wrangler.jsonc -----------------------------------------------------------------------

/** Removes `//` and `/* *\/` comments and trailing commas, leaving string contents alone. */
export function stripJsonComments(text: string): string {
  let out = '';
  let i = 0;
  let inString = false;
  while (i < text.length) {
    const ch = text[i]!;
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (ch === '\\' && next !== undefined) {
        out += next;
        i += 2;
        continue;
      }
      if (ch === '"') inString = false;
      i++;
    } else if (ch === '"') {
      inString = true;
      out += ch;
      i++;
    } else if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i++;
    } else if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? text.length : end + 2;
    } else {
      out += ch;
      i++;
    }
  }
  return out.replace(/,(\s*[}\]])/g, '$1');
}

interface WranglerSection {
  name?: string;
  vars?: Record<string, string>;
  hyperdrive?: { binding?: string; id?: string }[];
  r2_buckets?: { binding?: string; bucket_name?: string }[];
  queues?: { producers?: { queue?: string }[]; consumers?: { queue?: string; dead_letter_queue?: string }[] };
}
export interface WranglerConfig extends WranglerSection {
  env?: Record<string, WranglerSection>;
}

interface Resources {
  worker: string | null;
  buckets: string[];
  queues: string[];
  hyperdrive: string[];
}

function resourcesOf(section: WranglerSection, fallbackName: string | null): Resources {
  const queues = new Set<string>();
  for (const p of section.queues?.producers ?? []) if (p.queue) queues.add(p.queue);
  for (const c of section.queues?.consumers ?? []) {
    if (c.queue) queues.add(c.queue);
    if (c.dead_letter_queue) queues.add(c.dead_letter_queue);
  }
  return {
    worker: section.name ?? fallbackName,
    buckets: (section.r2_buckets ?? []).map((b) => b.bucket_name).filter((b): b is string => Boolean(b)),
    queues: [...queues],
    hyperdrive: (section.hyperdrive ?? []).map((h) => h.id).filter((h): h is string => Boolean(h)),
  };
}

/**
 * Checks the `env.<name>` section of wrangler.jsonc against the registry, and
 * that it shares no bucket, queue or Hyperdrive configuration with the other
 * deployed environment or with development.
 */
export function checkWrangler(config: WranglerConfig, name: DeployedEnvironment, options: { registry?: Registry } = {}): Problem[] {
  const registry = options.registry ?? ENVIRONMENTS;
  const problems: Problem[] = [];
  const add = (code: Problem['code'], subject: string, message: string) => problems.push({ code, subject, message });
  const section = config.env?.[name];
  if (!section) {
    add('not_this_environment', `env.${name}`, `wrangler.jsonc has no env.${name} section.`);
    return problems;
  }
  const mine = registry[name];
  const at = (key: string) => `wrangler.jsonc env.${name}.${key}`;
  const res = resourcesOf(section, null);

  if (section.vars?.PARITY_ENVIRONMENT !== name) add('environment_mismatch', at('vars.PARITY_ENVIRONMENT'), `env.${name} must set vars.PARITY_ENVIRONMENT to "${name}".`);
  if (section.name !== undefined && section.name !== mine.workerName) add('not_this_environment', at('name'), `The ${name} Worker is named ${mine.workerName}.`);
  if (name === 'staging' && section.name === undefined) add('not_this_environment', at('name'), `env.staging must name its own Worker (${mine.workerName}).`);
  if (res.buckets.length !== 1 || res.buckets[0] !== mine.r2Bucket) add('not_this_environment', at('r2_buckets'), `The ${name} bucket is ${mine.r2Bucket}.`);
  for (const queue of res.queues) {
    if (queue !== mine.queue && queue !== mine.deadLetterQueue) add('not_this_environment', at('queues'), `Queue ${queue} is not a ${name} queue (${mine.queue}, ${mine.deadLetterQueue}).`);
  }
  if (!res.queues.includes(mine.queue)) add('not_this_environment', at('queues'), `The ${name} queue is ${mine.queue}.`);
  for (const id of res.hyperdrive) {
    if (PLACEHOLDER_ID.test(id)) add('placeholder', at('hyperdrive'), `The Hyperdrive id is still the placeholder: the ${name} database connection has not been provisioned.`);
    else if (!mine.hyperdriveId) add('registry_incomplete', 'hyperdriveId', `The ${name} Hyperdrive id is not recorded in the environment registry.`);
    else if (id !== mine.hyperdriveId) add('not_this_environment', at('hyperdrive'), `The Hyperdrive id is not the ${name} one.`);
  }
  if (res.hyperdrive.length === 0) add('not_this_environment', at('hyperdrive'), `env.${name} has no Hyperdrive binding.`);

  // Shares nothing with any other environment in the file.
  const sections: [string, WranglerSection][] = [['(top level)', config], ...Object.entries(config.env ?? {}).filter(([key]) => key !== name)];
  for (const [label, sibling] of sections) {
    const theirs = resourcesOf(sibling, null);
    const shared = [
      ...res.buckets.filter((b) => theirs.buckets.includes(b)).map((b) => `bucket ${b}`),
      ...res.queues.filter((q) => theirs.queues.includes(q)).map((q) => `queue ${q}`),
      ...res.hyperdrive.filter((h) => !PLACEHOLDER_ID.test(h) && theirs.hyperdrive.includes(h)).map(() => 'the Hyperdrive configuration'),
    ];
    for (const what of shared) add('shared_resource', `wrangler.jsonc env.${name}`, `env.${name} shares ${what} with ${label === '(top level)' ? 'the top-level (development) configuration' : `env.${label}`}.`);
  }
  const expectedVars = section.vars ?? {};
  const appUrl = expectedVars.PARITY_APP_URL;
  if (appUrl) problems.push(...checkEnvironment({ PARITY_ENVIRONMENT: name, PARITY_APP_URL: appUrl }, { registry }).filter((p) => p.subject === 'PARITY_APP_URL'));
  if (expectedVars.PARITY_AUTH === 'local') add('forbidden_setting', at('vars.PARITY_AUTH'), `Development identities are not allowed in ${name}.`);
  if (expectedVars.PARITY_LOCAL_PREVIEW === '1') add('forbidden_setting', at('vars.PARITY_LOCAL_PREVIEW'), `PARITY_LOCAL_PREVIEW must not be set in ${name}.`);
  return problems;
}

/** Problems that mean "this environment has not been created yet", as opposed to "this is pointed at the wrong place". */
export const isUnprovisioned = (problem: Problem): boolean => problem.code === 'placeholder' || problem.code === 'registry_incomplete';
