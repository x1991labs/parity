import { userRoute } from '@/server/api';
import { resetMemberRole, setMemberRole } from '@/server/members';

export const runtime = 'nodejs';
type P = { org: string; user: string };

export const PUT = userRoute<P>(async ({ auth, params, body, ip }) => ({
  member: await setMemberRole(auth, params.org, params.user, await body(), ip),
}));
export const DELETE = userRoute<P>(async ({ auth, params, ip }) => ({
  member: await resetMemberRole(auth, params.org, params.user, ip),
}));
