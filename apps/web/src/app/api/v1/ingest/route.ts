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
    // Only with PARITY_INGEST_TIMING=1 (measurements): phase durations, never content.
    const timing: Record<string, string> = result.timing ? { 'Server-Timing': result.timing.map(([phase, ms]) => `${phase};dur=${ms}`).join(', ') } : {};
    return json(result.body, result.status, timing);
  },
  { csrf: false },
);
