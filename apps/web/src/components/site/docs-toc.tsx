'use client';

import { useEffect, useState } from 'react';
import { cn } from '@x1991/ui';
import type { TocEntry } from '@/lib/docs/render';

/** "On this page". Highlights the section currently at the top of the viewport. */
export function DocsToc({ entries }: { entries: TocEntry[] }) {
  const [active, setActive] = useState<string | undefined>(entries[0]?.id);
  useEffect(() => {
    const headings = entries.map((entry) => document.getElementById(entry.id)).filter((el): el is HTMLElement => el !== null);
    if (headings.length === 0) return;
    const update = () => {
      let current = headings[0]!.id;
      for (const heading of headings) {
        if (heading.getBoundingClientRect().top <= 96) current = heading.id;
        else break;
      }
      // At the very bottom the last sections can never reach the top; pick the last one.
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4) current = headings[headings.length - 1]!.id;
      setActive(current);
    };
    update();
    window.addEventListener('scroll', update, { passive: true });
    window.addEventListener('resize', update);
    return () => {
      window.removeEventListener('scroll', update);
      window.removeEventListener('resize', update);
    };
  }, [entries]);

  if (entries.length < 2) return null;
  return (
    <nav aria-label="On this page" className="text-[12.5px]">
      <h2 className="pb-2 text-[11px] font-medium uppercase tracking-[0.06em] text-fg-3">On this page</h2>
      <ul className="border-l border-line">
        {entries.map((entry) => (
          <li key={entry.id}>
            <a
              href={`#${entry.id}`}
              aria-current={active === entry.id ? 'location' : undefined}
              className={cn('-ml-px block border-l py-1 leading-snug', entry.depth === 3 ? 'pl-6' : 'pl-3', active === entry.id ? 'border-fg text-fg' : 'border-transparent text-fg-3 hover:text-fg')}
            >
              {entry.text}
            </a>
          </li>
        ))}
      </ul>
    </nav>
  );
}
