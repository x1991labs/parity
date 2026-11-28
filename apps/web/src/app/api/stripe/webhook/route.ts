import { handleStripeWebhook } from '@/server/billing';
import { route } from '@/server/http';

export const runtime = 'nodejs';

/** Authenticated by the Stripe signature over the raw body. */
export const POST = route((req) => handleStripeWebhook(req), { csrf: false });
