'use client';

import { EmptyState, Skeleton } from '@x1991/ui';
import type { ApiError } from '@/lib/api-client';
import type { AuditResponse } from '@/lib/api-types';
import { describeError } from '@/lib/workspace/context';
import { absoluteTime, relativeTime } from './model';

const ACTION_LABEL: Record<string, string> = {
  'project.create': 'Created project',
  'project.update': 'Changed project settings',
  'project.delete': 'Deleted project',
  'token.create': 'Created token',
  'token.revoke': 'Revoked token',
  'run.ingest': 'Uploaded run',
  'run.delete': 'Deleted run',
  'review.set': 'Classified difference',
  'review.clear': 'Cleared classification',
  'member.role.set': 'Changed role',
  'member.role.reset': 'Reset role',
  'plan.change': 'Changed plan',
};

function summarise(metadata: Record<string, unknown>): string {
  const parts: string[] = [];
  const before = metadata.before as Record<string, unknown> | string | null | undefined;
  const after = metadata.after as Record<string, unknown> | string | null | undefined;
  const text = (v: unknown) => (v && typeof v === 'object' ? String((v as Record<string, unknown>).classification ?? (v as Record<string, unknown>).plan ?? (v as Record<string, unknown>).role ?? '') : v == null ? '' : String(v));
  if (before !== undefined || after !== undefined) parts.push(`${text(before) || 'unreviewed'} → ${text(after) || 'unreviewed'}`);
  for (const key of ['name', 'scenario_id', 'difference_id', 'plan', 'role']) {
    const value = metadata[key];
    if (typeof value === 'string' && value) parts.push(value);
  }
  return parts.join(' · ');
}

/** Append-only history of who changed what. Entries are never edited or removed by users. */
export function AuditTable({ data, error }: { data?: AuditResponse; error?: ApiError }) {
  if (error) {
    return error.code === 'plan_required' ? (
      <EmptyState title="The audit log is part of the Team plan">Every classification, token and settings change is recorded with who made it and when. Upgrade the workspace to read the history.</EmptyState>
    ) : (
      <p className="text-[12.5px] text-bad">{describeError(error)}</p>
    );
  }
  if (!data) return <Skeleton className="h-40 w-full" />;
  if (data.entries.length === 0) return <p className="text-[12.5px] text-fg-3">Nothing has been recorded yet.</p>;
  return (
    <div className="overflow-hidden rounded-[var(--x-radius-lg)] border border-line">
      {data.entries.map((entry) => (
        <div key={entry.id} className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-4 border-b border-line px-3.5 py-2 last:border-b-0">
          <div className="min-w-0">
            <p className="truncate text-[13px] text-fg">
              {ACTION_LABEL[entry.action] ?? entry.action}
              <span className="ml-2 font-mono text-[11.5px] text-fg-3">{summarise(entry.metadata)}</span>
            </p>
            <p className="truncate text-[12px] text-fg-3">{entry.actor.email ?? (entry.actor.token_id ? `project token ${entry.actor.token_id}` : 'system')}</p>
          </div>
          <time className="tabular self-center text-[12px] text-fg-3" dateTime={entry.created_at} title={absoluteTime(entry.created_at)} suppressHydrationWarning>
            {relativeTime(entry.created_at)}
          </time>
        </div>
      ))}
    </div>
  );
}
