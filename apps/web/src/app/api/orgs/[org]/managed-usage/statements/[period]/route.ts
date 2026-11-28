import { userRoute } from '@/server/api';
import { getStatement } from '@/server/usage-ledger';

export const runtime = 'nodejs';
type P = { org: string; period: string };

/** The consolidated monthly statement (YYYY-MM), computed from the usage ledger. Any member of the organisation. */
export const GET = userRoute<P>(({ auth, params }) => getStatement(auth, params.org, params.period));
