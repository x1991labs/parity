import { clerkMiddleware } from '@clerk/nextjs/server';
import { NextResponse, type NextFetchEvent, type NextRequest } from 'next/server';
import { signUpRedirect } from './server/gates';

/**
 * Clerk runs here only when Clerk is the identity provider — the same rule as
 * `config.authMode` in src/server/env.ts (PARITY_AUTH, else "is
 * CLERK_SECRET_KEY set"). In local identity mode (development / tests, no
 * Clerk keys) the proxy is a pass-through, so the app boots without Clerk.
 */
const clerk = clerkMiddleware();

function clerkEnabled(): boolean {
  const mode = process.env.PARITY_AUTH?.trim().toLowerCase();
  return mode ? mode === 'clerk' : Boolean(process.env.CLERK_SECRET_KEY);
}

export default function proxy(request: NextRequest, event: NextFetchEvent) {
  // The public-registration gate: while it is shut the sign-up page is not served.
  const redirect = signUpRedirect(request.nextUrl.pathname, process.env);
  if (redirect) return NextResponse.redirect(new URL(redirect, request.url));
  return clerkEnabled() ? clerk(request, event) : NextResponse.next();
}

// Clerk runs only where a session can matter: the workspace, the sign-in and
// sign-up pages, and the session-authenticated API. Public pages (landing,
// docs, pricing, demo) are static and never pass through it, so they carry no
// Clerk cookies, redirects or latency.
//
// Machine endpoints are excluded on purpose. They never use a Clerk session:
//   /api/v1/ingest                project token (and the proxy would buffer bodies only up to 10 MB)
//   /api/v1/executor/*            the executor's Ed25519 signature over the raw body (managed execution)
//   /api/{stripe,clerk,resend}/webhook   provider signature over the raw body
//   /api/internal/*               CRON_SECRET bearer / queue secret
//   /api/notifications/unsubscribe  signed link from an email
//   /api/health                   liveness
export const config = {
  matcher: [
    '/app/:path*',
    '/sign-in/:path*',
    '/sign-up/:path*',
    '/(api|trpc)((?!/v1/ingest|/v1/executor/|/stripe/webhook|/clerk/webhook|/resend/webhook|/internal/|/notifications/unsubscribe|/health).*)',
  ],
};
