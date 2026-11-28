import type { ReactNode } from 'react';
import { SiteFooter } from '@/components/site/site-footer';
import { SiteHeader } from '@/components/site/site-header';
import { SITE } from '@/lib/site';
import '@/components/site/site.css';

export default function SiteLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-dvh flex-col">
      {SITE.preLaunch ? (
        <p role="note" className="p-notice">
          <strong>Pre-release.</strong> Not publicly available yet.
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
