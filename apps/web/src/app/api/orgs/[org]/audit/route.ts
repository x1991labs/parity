import { userRoute } from '@/server/api';
import { getOrgAudit } from '@/server/audit';

export const runtime = 'nodejs';
type P = { org: string };

export const GET = userRoute<P>(({ auth, params, page }) => getOrgAudit(auth, params.org, page()));
