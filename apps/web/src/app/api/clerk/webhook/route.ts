import { handleClerkWebhook } from '@/server/clerk-webhook';
import { route } from '@/server/http';

export const runtime = 'nodejs';

/** Authenticated by the Clerk (Standard Webhooks) signature over the raw body. */
export const POST = route((req) => handleClerkWebhook(req), { csrf: false });
