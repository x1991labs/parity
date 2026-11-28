import { userRoute } from '@/server/api';
import { MANAGED_ROUTE } from '@/server/managed/gate';
import { getManagedRun } from '@/server/managed/runs';

export const runtime = 'nodejs';
type P = { org: string; run: string };

/** One managed run: state, how it ended, what it reserved and cost. Any member. Gated: managed execution. */
export const GET = userRoute<P>(({ auth, params }) => getManagedRun(auth, params.org, params.run), MANAGED_ROUTE);
