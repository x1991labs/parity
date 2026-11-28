'use client';

import Link from 'next/link';
import type { ReactNode } from 'react';
import { buttonClass } from '@x1991/ui';
import { AppShell } from '@/components/shell/app-shell';
import { SITE } from '@/lib/site';

export function DemoShell({ children }: { children: ReactNode }) {
  return (
    <AppShell
      home="/"
      projectsHref="/demo"
      nav={[
        { title: 'Project', items: [{ label: 'shop-api', href: '/demo', prefix: true }] },
      ]}
      workspace={<div className="rounded-[5px] px-1 text-[12px] leading-relaxed text-fg-3">Demo workspace</div>}
      account={
        <div className="flex flex-col gap-1.5">
          {SITE.preLaunch ? null : (
            <Link href="/sign-up" className={buttonClass('primary', 'sm', 'w-full')}>
              Create a workspace
            </Link>
          )}
          <Link href="/docs/quickstart" className={buttonClass('ghost', 'sm', 'w-full')}>
            Quickstart
          </Link>
        </div>
      }
      banner={
        <span>
          <strong className="font-medium text-fg">Demo data</strong> from the Shop API example, with seeded regressions. Classifications stay in this tab.
        </span>
      }
    >
      {children}
    </AppShell>
  );
}
