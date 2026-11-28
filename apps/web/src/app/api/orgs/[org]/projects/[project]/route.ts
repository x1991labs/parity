import { userRoute } from '@/server/api';
import { deleteProject, getProject, updateProject } from '@/server/projects';

export const runtime = 'nodejs';
type P = { org: string; project: string };

export const GET = userRoute<P>(async ({ auth, params }) => ({ project: await getProject(auth, params.org, params.project) }));
export const PATCH = userRoute<P>(async ({ auth, params, body, ip }) => ({
  project: await updateProject(auth, params.org, params.project, await body(), ip),
}));
export const DELETE = userRoute<P>(async ({ auth, params, ip }) => {
  await deleteProject(auth, params.org, params.project, ip);
  return { ok: true };
});
