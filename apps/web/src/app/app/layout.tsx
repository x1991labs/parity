import type { Metadata } from 'next';
import type { ReactNode } from 'react';
import { ClerkBoundary } from '@/components/auth/clerk-boundary';
import { WorkspaceShell } from './workspace-shell';

export const metadata: Metadata = { title: 'Workspace', robots: { index: false, follow: false } };

export default function WorkspaceLayout({ children }: { children: ReactNode }) {
  return (
    <ClerkBoundary>
      <WorkspaceShell>{children}</WorkspaceShell>
    </ClerkBoundary>
  );
}
