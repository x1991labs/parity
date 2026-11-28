import { userRoute } from '@/server/api';
import { deleteRun, getRun } from '@/server/runs';

export const runtime = 'nodejs';
type P = { org: string; run: string };

// `?limit=N` returns only the first N scenario rows (see getRun).
export const GET = userRoute<P>(({ auth, params, query }) => getRun(auth, params.org, params.run, { limit: Number(query.get('limit')) || undefined }));
export const DELETE = userRoute<P>(async ({ auth, params, ip }) => {
  await deleteRun(auth, params.org, params.run, ip);
  return { ok: true };
});
