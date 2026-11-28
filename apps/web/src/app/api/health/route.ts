import { one } from '@/server/db';
import { config } from '@/server/env';
import { route } from '@/server/http';

export const runtime = 'nodejs';

/** Liveness + database reachability. No authentication, no tenant data. */
export const GET = route(async () => {
  await one('SELECT 1 AS ok');
  return { ok: true, auth_mode: config.authMode };
});
