import type { Metadata, Viewport } from 'next';
import type { ReactNode } from 'react';
import { ClerkProvider } from '@clerk/nextjs';
import { GeistSans } from 'geist/font/sans';
import { GeistMono } from 'geist/font/mono';
import { themeScript } from '@x1991/ui';
import { SITE } from '@/lib/site';
import './globals.css';

export const metadata: Metadata = {
  metadataBase: new URL(SITE.url),
  title: { default: `${SITE.name} — ${SITE.tagline}`, template: `%s — ${SITE.name}` },
  description: SITE.description,
  applicationName: SITE.name,
  authors: [{ name: 'x1991 Labs', url: 'https://x1991labs.com' }],
  openGraph: { type: 'website', siteName: SITE.name, title: `${SITE.name} — ${SITE.tagline}`, description: SITE.description, url: SITE.url },
  twitter: { card: 'summary', title: `${SITE.name} — ${SITE.tagline}`, description: SITE.description },
  robots: { index: true, follow: true },
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: '#fbfaf7' },
    { media: '(prefers-color-scheme: dark)', color: '#0a0a0b' },
  ],
  width: 'device-width',
  initialScale: 1,
};

/**
 * Clerk is the identity provider. Without a publishable key (local identity
 * mode, CI) the provider is skipped so nothing tries to reach Clerk.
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

export default function RootLayout({ children }: { children: ReactNode }) {
  const body = clerkEnabled ? <ClerkProvider appearance={clerkAppearance}>{children}</ClerkProvider> : children;
  return (
    <html lang="en" className={`${GeistSans.variable} ${GeistMono.variable}`} suppressHydrationWarning>
      <head>
        <script dangerouslySetInnerHTML={{ __html: themeScript }} />
      </head>
      <body>{body}</body>
    </html>
  );
}
