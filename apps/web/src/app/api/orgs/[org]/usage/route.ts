import { userRoute } from '@/server/api';
import { getUsage } from '@/server/quotas';

export const runtime = 'nodejs';
type P = { org: string };

/** Current usage against the plan's quotas. Any member of the organisation. */
export const GET = userRoute<P>(({ auth, params }) => getUsage(auth, params.org));
