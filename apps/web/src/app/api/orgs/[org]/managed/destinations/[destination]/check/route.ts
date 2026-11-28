import { userRoute } from '@/server/api';
import { MANAGED_ROUTE } from '@/server/managed/gate';
import { checkDestination } from '@/server/managed/verification';

export const runtime = 'nodejs';
export const maxDuration = 30;
type P = { org: string; destination: string };

/** Checks the challenge now: a first verification, or a re-check (a failed re-check revokes). Admins. Gated: managed execution. */
export const POST = userRoute<P>(({ auth, params, ip }) => checkDestination(auth, params.org, params.destination, ip), MANAGED_ROUTE);
