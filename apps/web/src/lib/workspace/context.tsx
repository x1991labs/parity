'use client';

import { createContext, useContext } from 'react';
import useSWR, { type SWRConfiguration } from 'swr';
import { ApiError, fetcher } from '@/lib/api-client';
import type { MeResponse, OrgDto, PlanId, UserDto } from '@/lib/api-types';

export interface Workspace {
  me: MeResponse;
  user: UserDto;
  org: OrgDto;
  /** Re-reads the session (after a plan change, an organisation switch, …). */
  refresh: () => Promise<unknown>;
}

export const WorkspaceContext = createContext<Workspace | null>(null);

export function useWorkspace(): Workspace {
  const value = useContext(WorkspaceContext);
  if (!value) throw new Error('useWorkspace must be used inside the workspace layout');
  return value;
}

/** SWR over the typed API client. Pass null to skip. */
export function useApi<T>(path: string | null, config?: SWRConfiguration<T, ApiError>) {
  return useSWR<T, ApiError>(path, fetcher, { revalidateOnFocus: false, shouldRetryOnError: false, ...config });
}

export const PLAN_NAME: Record<PlanId, string> = { free: 'Free', pro: 'Pro', team: 'Team' };

/** Turns an API failure into one sentence a person can act on. */
export function describeError(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === 'plan_required') {
      const plan = error.details?.required_plan;
      return `${error.message}${plan ? ` Available on the ${PLAN_NAME[plan]} plan.` : ''}`;
    }
    if (error.status === 429) return 'Too many requests. Wait a moment and try again.';
    return error.message;
  }
  return error instanceof Error ? error.message : 'Something went wrong.';
}
