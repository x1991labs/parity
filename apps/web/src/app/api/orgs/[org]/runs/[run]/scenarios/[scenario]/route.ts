import { userRoute } from '@/server/api';
import { getScenario } from '@/server/runs';

export const runtime = 'nodejs';
type P = { org: string; run: string; scenario: string };

export const GET = userRoute<P>(({ auth, params }) => getScenario(auth, params.org, params.run, params.scenario));
