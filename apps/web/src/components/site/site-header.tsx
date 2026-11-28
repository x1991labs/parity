'use client';

import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { buttonClass, cn, useTheme, type ThemeChoice } from '@x1991/ui';
import { SITE } from '@/lib/site';
import { Wordmark } from './wordmark';

const LINKS = [
  { label: 'Docs', href: '/docs', match: '/docs' },
  { label: 'Pricing', href: '/pricing', match: '/pricing' },
];

const THEME_LABEL: Record<ThemeChoice, string> = { system: 'System theme', light: 'Light theme', dark: 'Dark theme' };

function ThemeIcon({ choice }: { choice: ThemeChoice }) {
  const common = { width: 15, height: 15, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.3, strokeLinecap: 'round' as const, strokeLinejoin: 'round' as const, 'aria-hidden': true };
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
    <button type="button" onClick={cycle} title={`${THEME_LABEL[choice]} — click to change`} aria-label={`${THEME_LABEL[choice]}. Change theme`} className={cn('inline-flex h-8 w-8 items-center justify-center rounded-[6px] text-fg-2 hover:bg-hover hover:text-fg', className)}>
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

  const linkClass = (active: boolean) => cn('rounded-[6px] px-2.5 py-1.5 text-[13px]', active ? 'text-fg' : 'text-fg-2 hover:text-fg');

  return (
    <header className="sticky top-0 z-40 border-b border-line bg-bg">
      <a href="#content" className="sr-only focus:not-sr-only focus:absolute focus:left-3 focus:top-2 focus:z-50 focus:rounded-[6px] focus:border focus:border-line-strong focus:bg-raised focus:px-3 focus:py-1.5 focus:text-[13px]">
        Skip to content
      </a>
      <div className={cn('mx-auto flex h-12 items-center gap-2 px-5', wide ? 'max-w-[1360px]' : 'max-w-[1120px]')}>
        <Link href="/" aria-label="Parity home" className="mr-3 inline-flex rounded-[4px]">
          <Wordmark />
        </Link>
        <nav aria-label="Primary" className="hidden items-center md:flex">
          {LINKS.map((link) => (
            <Link key={link.href} href={link.href} aria-current={pathname.startsWith(link.match) ? 'page' : undefined} className={linkClass(pathname.startsWith(link.match))}>
              {link.label}
            </Link>
          ))}
          <a href={SITE.repository} rel="noopener noreferrer" className={cn(linkClass(false), SITE.preLaunch && 'hidden')} hidden={SITE.preLaunch}>
            GitHub
          </a>
        </nav>
        <div className="ml-auto flex items-center gap-1">
          <ThemeToggle />
          {SITE.preLaunch ? null : (
            <Link href="/sign-in" prefetch={false} className={cn(buttonClass('ghost', 'md'), 'hidden md:inline-flex')}>
              Sign in
            </Link>
          )}
          <Link href="/docs/quickstart" className={buttonClass('primary', 'md')}>
            Get started
          </Link>
          <button type="button" aria-expanded={open} aria-controls="site-menu" aria-label={open ? 'Close menu' : 'Open menu'} onClick={() => setOpen((v) => !v)} className="-mr-2 inline-flex h-8 w-8 items-center justify-center rounded-[6px] text-fg-2 hover:bg-hover hover:text-fg md:hidden">
            <svg width="16" height="16" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" aria-hidden>
              {open ? <path d="m4 4 8 8M12 4l-8 8" /> : <path d="M2.5 5h11M2.5 11h11" />}
            </svg>
          </button>
        </div>
      </div>
      {open ? (
        <nav id="site-menu" aria-label="Primary" className="border-t border-line bg-bg px-5 py-2 md:hidden">
          {[...LINKS, { label: 'Interactive demo', href: '/demo', match: '/demo' }].map((link) => (
            <Link key={link.href} href={link.href} className="flex h-10 items-center border-b border-line text-[14px] text-fg">
              {link.label}
            </Link>
          ))}
          <a href={SITE.repository} rel="noopener noreferrer" hidden={SITE.preLaunch} className={cn('h-10 items-center border-b border-line text-[14px] text-fg', SITE.preLaunch ? 'hidden' : 'flex')}>
            GitHub
          </a>
          {SITE.preLaunch ? null : (
            <Link href="/sign-in" prefetch={false} className="flex h-10 items-center text-[14px] text-fg">
              Sign in
            </Link>
          )}
        </nav>
      ) : null}
    </header>
  );
}
