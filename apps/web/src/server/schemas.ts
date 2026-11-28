/** Small zod schemas reused across modules. */
import { z } from 'zod';
import type { PolicySettings, ProjectEnvironments } from '../lib/api-types.ts';

export const policyAction = z.enum(['fail', 'warn', 'ignore']);

export const policySchema = z.object({
  unexpected_changes: policyAction,
  environment_errors: policyAction,
  inconclusive: policyAction,
});

export const DEFAULT_POLICY: PolicySettings = {
  unexpected_changes: 'fail',
  environment_errors: 'fail',
  inconclusive: 'warn',
};

/** Only http(s) URLs are ever stored for things the UI may render as links. */
export const httpUrl = z
  .string()
  .trim()
  .max(500)
  .refine((value) => isHttpUrl(value), 'must be an http(s) URL');

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

const environmentMeta = z.object({
  label: z.string().trim().max(80).optional(),
  url: httpUrl.optional(),
  notes: z.string().max(2000).optional(),
});

export const environmentsSchema = z.object({
  baseline: environmentMeta.optional(),
  candidate: environmentMeta.optional(),
});

export const DEFAULT_ENVIRONMENTS: ProjectEnvironments = {
  baseline: { label: 'baseline' },
  candidate: { label: 'candidate' },
};

export function safeJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}
