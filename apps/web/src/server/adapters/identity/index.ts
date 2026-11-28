/**
 * Identity port factory. PARITY_AUTH=clerk|local; default `clerk` when
 * CLERK_SECRET_KEY is set. `local` is refused in production.
 */
import { config } from '../../env.ts';
import { createClerkIdentity, type ClerkBackend } from './clerk.ts';
import { createLocalIdentity } from './local.ts';
import type { IdentityProvider } from './types.ts';

export type { IdentityProvider, IdentitySession } from './types.ts';
export type { ClerkBackend } from './clerk.ts';

let clerkBackend: ClerkBackend | null = null;
let cached: { mode: string; provider: IdentityProvider } | null = null;

/** Test hook: a fake Clerk. Pass null to restore the real one. */
export function setClerkBackendForTests(backend: ClerkBackend | null): void {
  clerkBackend = backend;
  cached = null;
}

export function getIdentityProvider(): IdentityProvider {
  const mode = config.authMode;
  if (cached?.mode !== mode) {
    cached = { mode, provider: mode === 'clerk' ? createClerkIdentity(clerkBackend ?? undefined) : createLocalIdentity() };
  }
  return cached.provider;
}
