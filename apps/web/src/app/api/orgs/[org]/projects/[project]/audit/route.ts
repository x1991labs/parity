import { userRoute } from '@/server/api';
import { getProjectAudit } from '@/server/audit';

export const runtime = 'nodejs';
type P = { org: string; project: string };

export const GET = userRoute<P>(({ auth, params, page }) => getProjectAudit(auth, params.org, params.project, page()));
