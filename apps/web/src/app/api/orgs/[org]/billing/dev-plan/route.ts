import { userRoute } from '@/server/api';
import { setDevPlan } from '@/server/billing';

export const runtime = 'nodejs';
type P = { org: string };

/** Local billing provider only; 404 otherwise. */
export const POST = userRoute<P>(async ({ auth, params, body, ip }) => setDevPlan(auth, params.org, await body(), ip));
