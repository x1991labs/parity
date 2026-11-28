import { json, route } from '@/server/http';
import { handleIngest } from '@/server/ingest';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * Authenticated by project token (Authorization: Bearer pty_…) only.
 * No cookies are read, so there is no CSRF surface and no Clerk session.
 */
export const POST = route(
  async (req) => {
    const result = await handleIngest(req);
    return json(result.body, result.status);
  },
  { csrf: false },
);
