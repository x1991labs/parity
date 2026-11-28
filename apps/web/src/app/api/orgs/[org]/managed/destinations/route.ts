import { created, userRoute } from '@/server/api';
import { MANAGED_ROUTE } from '@/server/managed/gate';
import { createDestination, listDestinations } from '@/server/managed/verification';

export const runtime = 'nodejs';
type P = { org: string };

/** Origins this workspace asked to verify, with their challenges and state. Any member. Gated: managed execution. */
export const GET = userRoute<P>(({ auth, params }) => listDestinations(auth, params.org), MANAGED_ROUTE);

/** Issues the challenge for one origin (scheme + host + port). Admins. Gated: managed execution. */
export const POST = userRoute<P>(async ({ auth, params, body, ip }) => {
  const { created: isNew, ...result } = await createDestination(auth, params.org, await body(), ip);
  return isNew ? created(result) : result;
}, MANAGED_ROUTE);
