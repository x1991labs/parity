import { json, route } from '@/server/http';
import { checkReadiness } from '@/server/ops/readiness';

export const runtime = 'nodejs';

/**
 * Readiness: database, schema, required settings, environment separation.
 * 200 when all four pass, 503 otherwise. No authentication, no tenant data,
 * and no configuration in the answer — only which check failed.
 */
export const GET = route(async () => {
  const readiness = await checkReadiness();
  return json(readiness, readiness.ready ? 200 : 503);
});
