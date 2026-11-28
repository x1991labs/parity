import { userRoute } from '@/server/api';
import { getRunCost } from '@/server/usage-ledger';

export const runtime = 'nodejs';
type P = { org: string; run: string };

/** What one managed run cost and why. Any member of the organisation. */
export const GET = userRoute<P>(({ auth, params }) => getRunCost(auth, params.org, params.run));
