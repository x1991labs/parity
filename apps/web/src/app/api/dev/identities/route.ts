import { route } from '@/server/http';
import { listDevIdentities } from '@/server/me';

export const runtime = 'nodejs';

export const GET = route(() => listDevIdentities());
