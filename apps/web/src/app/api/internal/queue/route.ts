import { readJson, route } from '@/server/http';
import { assertInternalAuthorized, handleQueueRequest } from '@/server/jobs';

export const runtime = 'nodejs';
export const maxDuration = 300;

/**
 * Queue batches, forwarded by the Worker's `queue` handler (cloudflare/worker.ts).
 * Authorization: the isolate's internal token, or Bearer $CRON_SECRET.
 */
export const POST = route(
  async (req) => {
    // Before the body is read: an unauthorised caller costs nothing.
    assertInternalAuthorized(req);
    return handleQueueRequest(req, await readJson(req));
  },
  { csrf: false },
);
