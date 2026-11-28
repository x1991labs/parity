import { userRoute } from '@/server/api';
import { deleteRun, getRun } from '@/server/runs';

export const runtime = 'nodejs';
type P = { org: string; run: string };

export const GET = userRoute<P>(({ auth, params }) => getRun(auth, params.org, params.run));
export const DELETE = userRoute<P>(async ({ auth, params, ip }) => {
  await deleteRun(auth, params.org, params.run, ip);
  return { ok: true };
});
