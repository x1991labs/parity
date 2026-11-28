import { route, readJson } from '@/server/http';
import { assertInternalAuthorized } from '@/server/jobs';
import { executorStatus } from '@/server/managed/executor';
import { assertManagedExecution } from '@/server/managed/gate';
import { killSwitch, setKillSwitch } from '@/server/managed/runs';

export const runtime = 'nodejs';

/**
 * The operator's view of dispatch: the kill switch and the executor's last
 * poll (liveness, clock skew). Authorization: Bearer $CRON_SECRET.
 * Gated: managed execution.
 */
export const GET = route(
  async (req) => {
    assertManagedExecution();
    assertInternalAuthorized(req);
    return { kill_switch: await killSwitch(), executors: await executorStatus() };
  },
  { csrf: false },
);

/**
 * Flips the kill switch: `{ "paused": true, "reason": "…", "stop_running": false }`.
 * Hand-out stops with the executor's next poll. Authorization: Bearer $CRON_SECRET.
 */
export const POST = route(
  async (req) => {
    assertManagedExecution();
    assertInternalAuthorized(req);
    return { kill_switch: await setKillSwitch(await readJson(req)) };
  },
  { csrf: false },
);
