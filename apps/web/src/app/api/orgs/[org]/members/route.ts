import { userRoute } from '@/server/api';
import { listMembers } from '@/server/members';

export const runtime = 'nodejs';
type P = { org: string };

/** Read-only: people are invited and removed in Clerk. */
export const GET = userRoute<P>(({ auth, params }) => listMembers(auth, params.org));
