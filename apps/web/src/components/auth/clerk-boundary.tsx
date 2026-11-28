import type { ReactNode } from 'react';
import { ClerkProvider } from '@clerk/nextjs';

/**
 * Clerk is the identity provider. Without a publishable key (local identity
 * mode, CI) the provider is skipped so nothing tries to reach Clerk.
 *
 * This boundary wraps only the routes that need a session: the workspace
 * (/app) and the sign-in and sign-up pages. It must never be mounted in the
 * root layout: that would ship Clerk's client, its cookies and its network
 * requests to every public page.
 */
const clerkEnabled = Boolean(process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY) && process.env.PARITY_AUTH !== 'local';

const clerkAppearance = {
  variables: {
    colorPrimary: 'var(--x-fg)',
    colorBackground: 'var(--x-raised)',
    colorText: 'var(--x-fg)',
    colorTextSecondary: 'var(--x-fg-2)',
    colorInputBackground: 'var(--x-raised)',
    colorInputText: 'var(--x-fg)',
    colorDanger: 'var(--x-bad)',
    colorSuccess: 'var(--x-ok)',
    colorWarning: 'var(--x-warn)',
    colorNeutral: 'var(--x-fg)',
    borderRadius: '6px',
    fontFamily: 'var(--font-geist-sans)',
    fontSize: '13px',
  },
};

export function ClerkBoundary({ children }: { children: ReactNode }) {
  return clerkEnabled ? <ClerkProvider appearance={clerkAppearance}>{children}</ClerkProvider> : <>{children}</>;
}
