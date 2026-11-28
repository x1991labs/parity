import { route } from '@/server/http';
import { handleResendWebhook } from '@/server/outbox';

export const runtime = 'nodejs';

/** Delivery status from Resend. Authenticated by the Svix signature over the raw body. */
export const POST = route((req) => handleResendWebhook(req), { csrf: false });
