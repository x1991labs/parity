import Link from 'next/link';
import { SITE } from '@/lib/site';
import { Wordmark } from './wordmark';

const COLUMNS: Array<{ title: string; links: Array<{ label: string; href: string; external?: boolean }> }> = [
  {
    title: 'Product',
    links: [
      { label: 'Interactive demo', href: '/demo' },
      { label: 'Pricing', href: '/pricing' },
      ...(SITE.preLaunch ? [] : [{ label: 'Sign in', href: '/sign-in' }]),
    ],
  },
  {
    title: 'Documentation',
    links: [
      { label: 'Quickstart', href: '/docs/quickstart' },
      { label: 'Configuration', href: '/docs/configuration' },
      { label: 'GitHub Actions', href: '/docs/github-actions' },
      { label: 'All documentation', href: '/docs' },
    ],
  },
  {
    title: 'Project',
    links: [
      ...(SITE.preLaunch ? [] : [{ label: 'GitHub', href: SITE.repository, external: true }]),
      { label: 'Security and data handling', href: '/docs/security' },
      { label: 'llms.txt', href: '/llms.txt' },
    ],
  },
];

export function SiteFooter() {
  return (
    <footer className="border-t border-line">
      <div className="mx-auto grid max-w-[1120px] gap-x-8 gap-y-8 px-5 py-10 sm:grid-cols-2 md:grid-cols-[1.6fr_1fr_1fr_1fr]">
        <div>
          <Link href="/" aria-label="Parity home" className="inline-flex rounded-[4px]">
            <Wordmark />
          </Link>
          <p className="mt-3 max-w-[30ch] text-[12.5px] leading-relaxed text-fg-3">Behavioural regression testing for APIs. The CLI is free to use.</p>
        </div>
        {COLUMNS.map((column) => (
          <nav key={column.title} aria-label={column.title}>
            <h2 className="text-[12px] font-medium text-fg">{column.title}</h2>
            <ul className="mt-2.5 space-y-1.5">
              {column.links.map((link) => (
                <li key={link.href}>
                  {link.external ? (
                    <a href={link.href} className="text-[12.5px] text-fg-2 hover:text-fg" rel="noopener noreferrer">
                      {link.label}
                    </a>
                  ) : (
                    <Link href={link.href} prefetch={false} className="text-[12.5px] text-fg-2 hover:text-fg">
                      {link.label}
                    </Link>
                  )}
                </li>
              ))}
            </ul>
          </nav>
        ))}
      </div>
      <div className="border-t border-line">
        <div className="mx-auto flex max-w-[1120px] flex-wrap items-center justify-between gap-x-6 gap-y-1 px-5 py-4 text-[12px] text-fg-3">
          <span>© {SITE.company}</span>
          <span>
            Parity is pre-release software (<span className="font-mono">v{SITE.version}</span>). Interfaces may change before 1.0.
          </span>
        </div>
      </div>
    </footer>
  );
}
