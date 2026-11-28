'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { cn, useTheme, type ThemeChoice } from '@x1991/ui';
import { SITE } from '@/lib/site';
import { Wordmark } from './wordmark';

const LINKS = [
  { label: 'Docs', href: '/docs', match: '/docs' },
  { label: 'Pricing', href: '/pricing', match: '/pricing' },
];

const THEME_LABEL: Record<ThemeChoice, string> = { system: 'System theme', light: 'Light theme', dark: 'Dark theme' };

function ThemeIcon({ choice }: { choice: ThemeChoice }) {
  const common = { width: 17, height: 17, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
  if (choice === 'light')
    return (
      <svg {...common}>
        <circle cx="8" cy="8" r="2.75" />
        <path d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05" />
      </svg>
    );
  if (choice === 'dark')
    return (
      <svg {...common}>
        <path d="M13.25 9.4A5.5 5.5 0 0 1 6.6 2.75a5.5 5.5 0 1 0 6.65 6.65Z" />
      </svg>
    );
  return (
    <svg {...common}>
      <rect x="2" y="3" width="12" height="8" rx="1.25" />
      <path d="M6 13.5h4" />
    </svg>
  );
}

export function ThemeToggle({ className }: { className?: string }) {
  const { choice, cycle } = useTheme();
  return (
    <button type="button" onClick={cycle} title={`${THEME_LABEL[choice]} — click to change`} aria-label={`${THEME_LABEL[choice]}. Change theme`} className={cn('p-icon-btn', className)}>
      <ThemeIcon choice={choice} />
    </button>
  );
}

export function SiteHeader() {
  const pathname = usePathname() ?? '/';
  const [open, setOpen] = useState(false);
  const wide = pathname.startsWith('/docs');
  useEffect(() => setOpen(false), [pathname]);
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open]);

  return (
    <header className="p-header">
      <a href="#content" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-2 focus:z-50 focus:rounded-[6px] focus:border focus:border-line-strong focus:bg-raised focus:px-3 focus:py-1.5 focus:text-[14px]">
        Skip to content
      </a>
      <div className={cn('p-header-row p-wrap', wide && 'p-wrap-wide')}>
        <Link href="/" aria-label="Parity home" className="mr-4 inline-flex rounded-[4px]">
          <Wordmark />
        </Link>
        <nav aria-label="Primary" className="p-desktop items-center">
          {LINKS.map((link) => (
            <Link key={link.href} href={link.href} aria-current={pathname.startsWith(link.match) ? 'page' : undefined} className="p-nav-link">
              {link.label}
            </Link>
          ))}
        </nav>
        <div className="ml-auto flex items-center gap-1.5">
          <ThemeToggle />
          {SITE.preLaunch ? null : (
            <Link href="/sign-in" prefetch={false} className="p-nav-link p-desktop">
              Sign in
            </Link>
          )}
          {SITE.preLaunch ? null : (
            <Link href="/docs/quickstart" className="p-btn p-btn-primary">
              Get started
            </Link>
          )}
          <button type="button" aria-expanded={open} aria-controls="site-menu" aria-label={open ? 'Close menu' : 'Open menu'} onClick={() => setOpen((v) => !v)} className="p-icon-btn p-mobile -mr-2">
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden>
              {open ? <path d="m4 4 8 8M12 4l-8 8" /> : <path d="M2.5 5h11M2.5 11h11" />}
            </svg>
          </button>
        </div>
      </div>
      {open ? (
        <nav id="site-menu" aria-label="Primary" className="p-menu p-mobile border-t border-line bg-bg px-6 py-1">
          {[...LINKS, { label: 'Interactive demo', href: '/demo', match: '/demo' }].map((link) => (
            <Link key={link.href} href={link.href}>
              {link.label}
            </Link>
          ))}
          {SITE.preLaunch ? null : (
            <Link href="/sign-in" prefetch={false}>
              Sign in
            </Link>
          )}
        </nav>
      ) : null}
    </header>
  );
}
