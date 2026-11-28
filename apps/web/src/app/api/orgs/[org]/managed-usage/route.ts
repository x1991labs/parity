import { userRoute } from '@/server/api';
import { getManagedUsage } from '@/server/usage-ledger';

export const runtime = 'nodejs';
type P = { org: string };

/** Managed execution spend: limit, spent, held, credits, rate. Any member of the organisation. */
export const GET = userRoute<P>(({ auth, params }) => getManagedUsage(auth, params.org));
