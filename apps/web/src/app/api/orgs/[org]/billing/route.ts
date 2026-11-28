import { userRoute } from '@/server/api';
import { getBilling } from '@/server/billing';

export const runtime = 'nodejs';
type P = { org: string };

export const GET = userRoute<P>(({ auth, params }) => getBilling(auth, params.org));
