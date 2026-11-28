import { created, userRoute } from '@/server/api';
import { createProject, listProjects } from '@/server/projects';

export const runtime = 'nodejs';
type P = { org: string };

export const GET = userRoute<P>(({ auth, params }) => listProjects(auth, params.org));
export const POST = userRoute<P>(async ({ auth, params, body, ip }) =>
  created({ project: await createProject(auth, params.org, await body(), ip) }),
);
