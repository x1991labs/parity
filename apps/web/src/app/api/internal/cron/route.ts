import { runCron } from '@/server/cron';
import { route } from '@/server/http';

export const runtime = 'nodejs';
export const maxDuration = 300;

/** Authorization: Bearer $CRON_SECRET. */
export const POST = route((req) => runCron(req), { csrf: false });
