import { userRoute } from '@/server/api';
import { listRunReviews, putReview } from '@/server/reviews';

export const runtime = 'nodejs';
type P = { org: string; run: string };

export const GET = userRoute<P>(({ auth, params }) => listRunReviews(auth, params.org, params.run));
export const PUT = userRoute<P>(async ({ auth, params, body, ip }) => putReview(auth, params.org, params.run, await body(), ip));
