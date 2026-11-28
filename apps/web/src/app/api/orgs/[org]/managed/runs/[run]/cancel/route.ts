import { userRoute } from '@/server/api';
import { MANAGED_ROUTE } from '@/server/managed/gate';
import { cancelManagedRun } from '@/server/managed/runs';

export const runtime = 'nodejs';
type P = { org: string; run: string };

/** Asks a managed run to stop. Members. Idempotent. Gated: managed execution. */
export const POST = userRoute<P>(({ auth, params, ip }) => cancelManagedRun(auth, params.org, params.run, ip), MANAGED_ROUTE);
