import { userRoute } from '@/server/api';
import { revokeToken } from '@/server/tokens';

export const runtime = 'nodejs';
type P = { org: string; project: string; token: string };

export const DELETE = userRoute<P>(async ({ auth, params, ip }) => ({
  token: await revokeToken(auth, params.org, params.project, params.token, ip),
}));
