import { userRoute } from '@/server/api';
import { getOrg, updateOrgSettings } from '@/server/members';

export const runtime = 'nodejs';
type P = { org: string };

export const GET = userRoute<P>(({ auth, params }) => ({ org: getOrg(auth, params.org) }));
export const PATCH = userRoute<P>(async ({ auth, params, body, ip }) => ({
  org: await updateOrgSettings(auth, params.org, await body(), ip),
}));
