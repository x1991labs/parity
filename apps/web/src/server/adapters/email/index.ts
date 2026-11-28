/**
 * Email port: a thin seam over the shared `@x1991/email` package (React Email
 * templates + Resend / local providers). EMAIL_PROVIDER=resend|local is read
 * by the package itself; this module adds a test hook and keeps the rest of
 * the server from importing the package directly.
 *
 * The package is loaded lazily, on first use: its templates are .tsx, which
 * the plain-Node scripts (seed, migrate, purge) cannot and need not load.
 *
 * Organisation invitations and all authentication email are Clerk's job.
 */
import type { EmailProvider, RunFailedProps } from '@x1991/email';

export type { EmailProvider, RunFailedProps };
export type EmailPackage = typeof import('@x1991/email');

let override: EmailProvider | null = null;

/** Test hook: a provider double. Pass null to restore the configured one. */
export function setEmailProviderForTests(provider: EmailProvider | null): void {
  override = provider;
}

export function loadEmailPackage(): Promise<EmailPackage> {
  return import('@x1991/email');
}

/** Built per call: construction is cheap and env changes take effect immediately. */
export function getEmailProvider(pkg: EmailPackage): EmailProvider {
  return override ?? pkg.createEmailProvider(process.env);
}

/**
 * Error classes are matched by name, not identity: it keeps working when a
 * bundler duplicates the package, and needs no eager import.
 */
export const isPermanentEmailError = (err: unknown): boolean => err instanceof Error && err.name === 'PermanentEmailError';
export const isRetryableEmailError = (err: unknown): err is Error & { retryAfterSeconds?: number } =>
  err instanceof Error && err.name === 'RetryableEmailError';
