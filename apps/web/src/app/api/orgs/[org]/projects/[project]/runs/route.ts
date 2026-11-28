import { userRoute } from '@/server/api';
import { listRuns } from '@/server/runs';

export const runtime = 'nodejs';
type P = { org: string; project: string };

export const GET = userRoute<P>(({ auth, params, query, page }) =>
  listRuns(auth, params.org, params.project, { ...page(), verdict: query.get('verdict'), pullRequest: query.get('pr') }),
);
