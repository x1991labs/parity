'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { cn } from '@x1991/ui';
import type { NavGroup } from '@/lib/docs/source';
import { DocsSearch } from './docs-search';

function NavList({ groups, pathname }: { groups: NavGroup[]; pathname: string }) {
  return (
    <div className="d-nav">
      <Link href="/docs" aria-current={pathname === '/docs' ? 'page' : undefined}>
        Overview
      </Link>
      {groups.map((group) => (
        <div key={group.title}>
          <h2>{group.title}</h2>
          <ul>
            {group.items.map((item) => (
              <li key={item.href}>
                <Link href={item.href} aria-current={pathname === item.href ? 'page' : undefined}>
                  {item.title}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

/** Desktop: a sticky sidebar. Mobile: a bar under the header that opens the same list. */
export function DocsNav({ groups }: { groups: NavGroup[] }) {
  const pathname = usePathname() ?? '/docs';
  const [open, setOpen] = useState(false);
  useEffect(() => setOpen(false), [pathname]);
  const current = groups.flatMap((g) => g.items).find((item) => item.href === pathname)?.title ?? 'Overview';

  return (
    <>
      <div className="sticky top-[61px] z-30 -mx-[24px] flex h-[48px] items-center gap-2 border-b border-line bg-bg px-[24px] lg:hidden">
        <button type="button" aria-expanded={open} aria-controls="docs-menu" onClick={() => setOpen((v) => !v)} className="-ml-2 flex h-[36px] min-w-0 flex-1 items-center gap-2 rounded-[6px] px-2 text-[15px] text-fg hover:bg-hover">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn('shrink-0 text-fg-3 transition-transform duration-[var(--x-fast)]', open && 'rotate-90')}>
            <path d="m6 3.5 4.5 4.5L6 12.5" />
          </svg>
          <span className="text-fg-3">Docs</span>
          <span className="truncate font-medium">{current}</span>
        </button>
        <DocsSearch compact />
      </div>
      {open ? (
        <nav id="docs-menu" aria-label="Documentation" className="-mx-[24px] border-b border-line bg-bg px-[14px] py-3 lg:hidden">
          <NavList groups={groups} pathname={pathname} />
        </nav>
      ) : null}
      <aside className="hidden lg:block">
        <div className="sticky top-[61px] flex max-h-[calc(100dvh-61px)] flex-col pb-6 pt-[56px]">
          <DocsSearch />
          <nav aria-label="Documentation" className="-ml-[10px] mt-5 min-h-0 flex-1 overflow-y-auto pb-6">
            <NavList groups={groups} pathname={pathname} />
          </nav>
        </div>
      </aside>
    </>
  );
}
