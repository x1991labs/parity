import { clerkMiddleware } from '@clerk/nextjs/server';
import { NextResponse, type NextFetchEvent, type NextRequest } from 'next/server';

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
  return clerkEnabled() ? clerk(request, event) : NextResponse.next();
}

// Machine endpoints are excluded on purpose. They never use a Clerk session:
//   /api/v1/ingest                project token (and the proxy would buffer bodies only up to 10 MB)
//   /api/{stripe,clerk,resend}/webhook   provider signature over the raw body
//   /api/internal/cron            CRON_SECRET bearer
//   /api/notifications/unsubscribe  signed link from an email
//   /api/health                   liveness
export const config = {
  matcher: [
    '/((?!_next|api/v1/ingest|api/stripe/webhook|api/clerk/webhook|api/resend/webhook|api/internal/|api/notifications/unsubscribe|api/health|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
    '/(api|trpc)((?!/v1/ingest|/stripe/webhook|/clerk/webhook|/resend/webhook|/internal/|/notifications/unsubscribe|/health).*)',
  ],
};
