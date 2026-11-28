import type { ReactNode } from 'react';
import { DocsNav } from '@/components/site/docs-nav';
import { DocsSearchDialog } from '@/components/site/docs-search';
import { docsNav } from '@/lib/docs/source';

export default function DocsLayout({ children }: { children: ReactNode }) {
  return (
    <div className="mx-auto max-w-[1360px] px-5 lg:grid lg:grid-cols-[236px_minmax(0,1fr)] lg:gap-x-8">
      <DocsNav groups={docsNav()} />
      <div className="min-w-0">{children}</div>
      <DocsSearchDialog />
    </div>
  );
}
