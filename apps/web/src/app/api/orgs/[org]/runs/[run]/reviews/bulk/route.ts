import { userRoute } from '@/server/api';
import { putReviewsBulk } from '@/server/reviews';

export const runtime = 'nodejs';
type P = { org: string; run: string };

export const PUT = userRoute<P>(async ({ auth, params, body, ip }) => putReviewsBulk(auth, params.org, params.run, await body(), ip));
