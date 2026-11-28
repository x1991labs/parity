import { userRoute } from '@/server/api';
import { MANAGED_ROUTE } from '@/server/managed/gate';
import { revokeDestination } from '@/server/managed/verification';

export const runtime = 'nodejs';
type P = { org: string; destination: string };

/** Withdraws a verification or an unmet challenge. Admins. Gated: managed execution. */
export const DELETE = userRoute<P>(({ auth, params, ip }) => revokeDestination(auth, params.org, params.destination, ip), MANAGED_ROUTE);
