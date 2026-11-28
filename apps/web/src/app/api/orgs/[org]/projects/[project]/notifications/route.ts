import { userRoute } from '@/server/api';
import { getNotificationSubscription, subscribeToRunFailed, unsubscribeFromRunFailed } from '@/server/notifications';

export const runtime = 'nodejs';
type P = { org: string; project: string };

/** The current user's own `run_failed` subscription for this project. */
export const GET = userRoute<P>(({ auth, params }) => getNotificationSubscription(auth, params.org, params.project));
export const PUT = userRoute<P>(({ auth, params }) => subscribeToRunFailed(auth, params.org, params.project));
export const DELETE = userRoute<P>(({ auth, params }) => unsubscribeFromRunFailed(auth, params.org, params.project));
