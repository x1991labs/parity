'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { cn } from '@x1991/ui';
import type { NavGroup } from '@/lib/docs/source';
import { DocsSearch } from './docs-search';

function NavList({ groups, pathname }: { groups: NavGroup[]; pathname: string }) {
  return (
    <>
      <Link href="/docs" aria-current={pathname === '/docs' ? 'page' : undefined} className={cn('flex h-7 items-center rounded-[5px] px-2 text-[13px]', pathname === '/docs' ? 'bg-active font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}>
        Overview
      </Link>
      {groups.map((group) => (
        <div key={group.title} className="mt-5">
          <h2 className="px-2 pb-1 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">{group.title}</h2>
          <ul>
            {group.items.map((item) => {
              const active = pathname === item.href;
              return (
                <li key={item.href}>
                  <Link href={item.href} aria-current={active ? 'page' : undefined} className={cn('flex min-h-7 items-center rounded-[5px] px-2 py-1 text-[13px] leading-snug', active ? 'bg-active font-medium text-fg' : 'text-fg-2 hover:bg-hover hover:text-fg')}>
                    {item.title}
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </>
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
      <div className="sticky top-12 z-30 -mx-5 flex h-11 items-center gap-2 border-b border-line bg-bg px-5 lg:hidden">
        <button type="button" aria-expanded={open} aria-controls="docs-menu" onClick={() => setOpen((v) => !v)} className="-ml-2 flex h-8 min-w-0 flex-1 items-center gap-2 rounded-[6px] px-2 text-[13px] text-fg hover:bg-hover">
          <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden className={cn('shrink-0 text-fg-3 transition-transform duration-[var(--x-fast)]', open && 'rotate-90')}>
            <path d="m6 3.5 4.5 4.5L6 12.5" />
          </svg>
          <span className="text-fg-3">Docs</span>
          <span className="truncate font-medium">{current}</span>
        </button>
        <DocsSearch compact />
      </div>
      {open ? (
        <nav id="docs-menu" aria-label="Documentation" className="-mx-5 border-b border-line bg-bg px-3 py-3 lg:hidden">
          <NavList groups={groups} pathname={pathname} />
        </nav>
      ) : null}
      <aside className="hidden lg:block">
        <div className="sticky top-12 flex max-h-[calc(100dvh-48px)] flex-col py-6 pr-4">
          <DocsSearch />
          <nav aria-label="Documentation" className="-ml-2 mt-4 min-h-0 flex-1 overflow-y-auto pb-6">
            <NavList groups={groups} pathname={pathname} />
          </nav>
        </div>
      </aside>
    </>
  );
}
