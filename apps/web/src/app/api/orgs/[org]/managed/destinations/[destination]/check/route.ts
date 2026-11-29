import { userRoute } from '@/server/api';
import { json } from '@/server/http';
import { MANAGED_ROUTE } from '@/server/managed/gate';
import { checkDestination } from '@/server/managed/verification';

export const runtime = 'nodejs';
export const maxDuration = 30;
type P = { org: string; destination: string };

/**
 * Checks the challenge: a first verification, or a re-check (a failed re-check
 * revokes). DNS method: answered at once. Well-known HTTP method: 202, and the
 * executor makes the request; this application never contacts the host.
 * Admins. Gated: managed execution.
 */
export const POST = userRoute<P>(async ({ auth, params, ip }) => {
  const result = await checkDestination(auth, params.org, params.destination, ip);
  return result.check.outcome === 'pending' ? json(result, 202) : result;
}, MANAGED_ROUTE);
