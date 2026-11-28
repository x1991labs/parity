import type { ReactNode } from 'react';
import { SiteFooter } from '@/components/site/site-footer';
import { SiteHeader } from '@/components/site/site-header';
import { SITE } from '@/lib/site';
import '@/components/site/site.css';

export default function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      {SITE.preLaunch ? (
        <p role="note" className="border-b border-line bg-surface px-5 py-2 text-center text-[12.5px] leading-relaxed text-fg-2">
          <span className="font-medium text-fg">Pre-release.</span> Parity is not publicly available yet: the CLI, the GitHub Action and the hosted workspace open at launch. The demo runs on example data.
        </p>
      ) : null}
      <SiteHeader />
      <div id="content" className="flex-1">
        {children}
      </div>
      <SiteFooter />
    </div>
  );
}
