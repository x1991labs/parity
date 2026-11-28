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
      { label: 'Security and data handling', href: '/docs/security' },
      { label: 'llms.txt', href: '/llms.txt' },
    ],
  },
];

export function SiteFooter() {
  return (
    <footer className="p-footer">
      <div className="p-wrap">
        <div className="p-footer-grid">
          <div>
            <Link href="/" aria-label="Parity home" className="inline-flex rounded-[4px]">
              <Wordmark />
            </Link>
            <p className="p-footer-blurb">Behavioural regression testing for APIs. The CLI is free to use.</p>
          </div>
          {COLUMNS.map((column) => (
            <nav key={column.title} aria-label={column.title}>
              <h2>{column.title}</h2>
              <ul>
                {column.links.map((link) => (
                  <li key={link.href}>
                    {link.external ? (
                      <a href={link.href} rel="noopener noreferrer">
                        {link.label}
                      </a>
                    ) : (
                      <Link href={link.href} prefetch={false}>
                        {link.label}
                      </Link>
                    )}
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
        <div className="p-footer-base">
          <span>© {SITE.company}</span>
          <span>
            Parity is pre-release software (<span className="font-mono">v{SITE.version}</span>). Interfaces may change before 1.0.
          </span>
        </div>
      </div>
    </footer>
  );
}
