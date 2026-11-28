import { route } from '@/server/http';
import { getMe } from '@/server/me';

export const runtime = 'nodejs';

/** 200 even when signed out (`user: null`), so the UI always learns the auth mode. */
export const GET = route((req) => getMe(req));
