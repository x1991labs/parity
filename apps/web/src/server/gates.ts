/**
 * The four release gates. Each is one environment variable, read by one
 * function, and none of them consults another:
 *
 *   gate                 variable                       unset means
 *   -------------------  -----------------------------  ---------------------------------------
 *   public registration  PARITY_PUBLIC_REGISTRATION=1   closed in production, open in development
 *   uploads (ingestion)  PARITY_UPLOADS=1               off in production, on in development
 *   managed execution    PARITY_MANAGED_EXECUTION=1     off, everywhere
 *   live billing         PARITY_ALLOW_LIVE_BILLING=1    off, everywhere
 *
 * "Production" is a production build that is not the loopback-only local
 * preview (the same rule as `config.isStrictProduction`). A deployment
 * therefore starts with all four gates shut and each one has to be opened by
 * name. Outside production the first two default to open, because a
 * development machine is not a public deployment and the documented local
 * flow (`npm run dev`, the seed, the Workers preview) uploads reports.
 *
 * Only the exact value `1` opens a gate. Any other value — `true`, `yes`, a
 * typo — closes it, in every environment: a gate that somebody tried to set
 * and misspelt must not fall back to an open default.
 *
 * PARITY_INGEST_DISABLED=1 is the operator's kill switch for uploads. It is
 * part of the uploads gate (it wins over PARITY_UPLOADS) and of no other.
 *
 * This module imports nothing, so the proxy and the Worker entry can use it.
 */

export type GateEnv = Record<string, string | undefined>;

export const GATES = ['publicRegistration', 'uploads', 'managedExecution', 'liveBilling'] as const;
export type Gate = (typeof GATES)[number];

/** The variable that opens each gate. */
export const GATE_VARIABLES: Record<Gate, string> = {
  publicRegistration: 'PARITY_PUBLIC_REGISTRATION',
  uploads: 'PARITY_UPLOADS',
  managedExecution: 'PARITY_MANAGED_EXECUTION',
  liveBilling: 'PARITY_ALLOW_LIVE_BILLING',
};

/** A production build that is not the loopback-only local preview. */
export function isStrictProductionEnv(env: GateEnv): boolean {
  return env.NODE_ENV === 'production' && env.PARITY_LOCAL_PREVIEW !== '1';
}

/** `1` → open; set to anything else → closed; unset or empty → the default. */
function flag(env: GateEnv, name: string, unset: boolean): boolean {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return unset;
  return raw.trim() === '1';
}

/** New people may create an account (Clerk mode). */
export function publicRegistrationOpen(env: GateEnv = process.env): boolean {
  return flag(env, GATE_VARIABLES.publicRegistration, !isStrictProductionEnv(env));
}

/** Reports are accepted by POST /api/v1/ingest. */
export function uploadsEnabled(env: GateEnv = process.env): boolean {
  if (env.PARITY_INGEST_DISABLED === '1') return false;
  return flag(env, GATE_VARIABLES.uploads, !isStrictProductionEnv(env));
}

/** Managed (cloud) execution: its routes answer, and it may reserve and spend. Off unless explicitly opened. */
export function managedExecutionEnabled(env: GateEnv = process.env): boolean {
  return flag(env, GATE_VARIABLES.managedExecution, false);
}

/** Live-mode Stripe keys and events are accepted. Off unless explicitly opened. */
export function liveBillingAllowed(env: GateEnv = process.env): boolean {
  return flag(env, GATE_VARIABLES.liveBilling, false);
}

export function resolveGates(env: GateEnv = process.env): Record<Gate, boolean> {
  return {
    publicRegistration: publicRegistrationOpen(env),
    uploads: uploadsEnabled(env),
    managedExecution: managedExecutionEnabled(env),
    liveBilling: liveBillingAllowed(env),
  };
}

/**
 * Registration allowlist for a closed deployment: comma-separated addresses
 * (`ada@example.com`) and domains (`@example.com`). People on it may create
 * an account while registration is closed (the owner, invited testers).
 */
export function registrationAllowed(email: string, env: GateEnv = process.env): boolean {
  if (publicRegistrationOpen(env)) return true;
  const address = email.trim().toLowerCase();
  if (!address.includes('@')) return false;
  const entries = (env.PARITY_REGISTRATION_ALLOWLIST ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return entries.some((entry) => (entry.startsWith('@') ? address.endsWith(entry) : entry === address));
}

/** Where the proxy sends a request for the sign-up page while registration is closed (null = serve it). */
export function signUpRedirect(pathname: string, env: GateEnv = process.env): string | null {
  if (publicRegistrationOpen(env)) return null;
  return pathname === '/sign-up' || pathname.startsWith('/sign-up/') ? '/sign-in' : null;
}
