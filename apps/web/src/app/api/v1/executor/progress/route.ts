import { route } from '@/server/http';
import { handleProgress } from '@/server/managed/executor';

export const runtime = 'nodejs';

/** The executor reports how far a run is. Signed by the executor. Gated: managed execution. */
export const POST = route((req) => handleProgress(req), { csrf: false });
