import { userRoute } from '@/server/api';
import { setSpendingLimit } from '@/server/usage-ledger';

export const runtime = 'nodejs';
type P = { org: string };

/** The hard monthly spending limit for managed execution. Admins; 0 switches it off, null returns to the plan default. */
export const PUT = userRoute<P>(async ({ auth, params, body, ip }) => setSpendingLimit(auth, params.org, await body(), ip));
